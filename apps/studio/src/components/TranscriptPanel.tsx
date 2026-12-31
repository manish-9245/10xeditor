import { useStudio } from '../store'
import type { AspectRatio, CaptionStyle } from '../types'
import Dex from './Dex'

const ASPECTS: AspectRatio[] = ['16:9', '9:16', '1:1', '4:5']
const CAPTION_STYLES: { id: CaptionStyle; name: string; blurb: string }[] = [
  { id: 'classic', name: 'Classic', blurb: 'Broadcast lower-third' },
  { id: 'kinetic', name: 'Kinetic', blurb: 'Word-by-word bounce' },
  { id: 'karaoke', name: 'Karaoke', blurb: 'Lime highlight sweep' },
  { id: 'minimal', name: 'Minimal', blurb: 'Quiet, no box' },
]

export default function TranscriptPanel() {
  const s = useStudio()
  const fillers = s.transcript.filter((w) => w.kind === 'filler' && !w.removed)
  const silences = s.transcript.filter((w) => w.kind === 'silence' && !w.removed)
  const silenceSecs = silences.reduce((a, w) => a + w.end - w.start, 0)
  const cut = (kind: 'filler' | 'silence' | 'all', label: string) => {
    const n = s.removeTranscript(kind)
    s.showToast(n ? `Removed ${n} ${label} — timeline ripple-trimmed` : `No ${label} left to remove`)
  }
  return (
    <section className="side-card studio-panel" aria-label="Transcript and reframing">
      <div className="panel-head">
        <Dex pose="director" size={30} /><strong>Transcript</strong>
        <span className="badge ghost">click a word to seek</span><span className="spacer" />
        <button className="mini-btn" disabled={!fillers.length} onClick={() => cut('filler', 'fillers')}>
          Remove fillers ({fillers.length})
        </button>
        <button className="mini-btn" disabled={!silences.length} onClick={() => cut('silence', 'silences')}>
          Remove silences ({silenceSecs.toFixed(1)}s)
        </button>
        <button className="mini-btn" disabled={!fillers.length && !silences.length} onClick={() => cut('all', 'cuts')}>
          Clean up all
        </button>
      </div>
      <p className="transcript" aria-label="Editable transcript">
        {s.transcript.map((w) => (
          <button key={w.id}
            className={`tword ${w.kind}${w.removed ? ' removed' : ''}${s.playhead >= w.start && s.playhead < w.end ? ' now' : ''}`}
            aria-label={w.removed ? `${w.text} (removed; seek to cut point)` : undefined}
            title={`${w.start.toFixed(1)}s${w.kind !== 'word' ? ` · ${w.kind}` : ''}${w.removed ? ' · removed — seeks to the cut point' : ''}`}
            onClick={() => s.seek(w.removed ? w.start : w.start + 0.01)}>
            {w.text}
          </button>
        ))}
      </p>
      <div className="legend-row">
        <span><i className="sw filler" /> filler</span><span><i className="sw silence" /> silence</span>
        <span><i className="sw removed" /> removed (ripple-trimmed on timeline)</span>
      </div>
      <div className="video-options">
        <div>
          <div className="sub-head"><strong>Aspect variant</strong><span className="muted">preview frame reframes live</span></div>
          <div className="aspect-row" role="group" aria-label="Aspect ratio">
            {ASPECTS.map((a) => (
              <button key={a} className={s.aspect === a ? 'selected' : ''} aria-pressed={s.aspect === a}
                onClick={() => { s.set({ aspect: a }); s.showToast(`Reframed to ${a} — safe areas updated`) }}>
                <span className={`aspect-box a-${a.replace(':', '-')}`} aria-hidden />{a}
              </button>
            ))}
          </div>
        </div>
        <div>
          <div className="sub-head"><strong>Caption style</strong>
            <button className="mini-btn" aria-pressed={s.captionsOn} onClick={() => s.set({ captionsOn: !s.captionsOn })}>
              {s.captionsOn ? 'Captions on' : 'Captions off'}
            </button>
          </div>
          <div className="caption-styles" role="group" aria-label="Caption style">
            {CAPTION_STYLES.map((c) => (
              <button key={c.id} className={s.captionStyle === c.id ? 'selected' : ''} aria-pressed={s.captionStyle === c.id}
                onClick={() => s.set({ captionStyle: c.id, captionsOn: true })}>
                <span className={`caption-sample cs-${c.id}`}>This edits itself</span>
                <strong>{c.name}</strong><small>{c.blurb}</small>
              </button>
            ))}
          </div>
        </div>
      </div>
    </section>
  )
}
