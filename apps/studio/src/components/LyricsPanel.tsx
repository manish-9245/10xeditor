import { useMemo, useState } from 'react'
import Dex from './Dex'
import {
  checkProsody, countSyllables, generateHooks, generateLyrics,
  type LyricGenre,
} from '../../../../packages/music/src/lyrics.ts'
import { breakCaptionLines, generateHookCaptions } from '../../../../packages/captions/src/craft.ts'

const GENRES: LyricGenre[] = ['pop', 'hiphop', 'lofi', 'edm', 'bollywood', 'hinglish']

/** Lyrics + caption craft: hook first, specific images, prosody checked. */
export default function LyricsPanel() {
  const [title, setTitle] = useState('City Lights')
  const [genre, setGenre] = useState<LyricGenre>('pop')
  const [image, setImage] = useState('your name still lit on my phone')
  const [draft, setDraft] = useState<ReturnType<typeof generateLyrics> | null>(null)
  const hooks = useMemo(() => generateHooks(title || 'Untitled', { genre }), [title, genre])
  const captionHooks = useMemo(
    () => generateHookCaptions({ topic: title || undefined }),
    [title],
  )
  const sample = breakCaptionLines(
    'when the rain finally stopped, we walked home through the empty city streets',
    { profile: 'social-vertical' },
  )
  const prosody = draft
    ? checkProsody(draft.hook, [0, 1, 2, 3].map((beat) => ({ pitch: 64 + beat, startBeat: beat, durationBeats: 1 })))
    : null

  return (
    <section className="side-card studio-panel" aria-label="Lyrics and caption craft">
      <div className="panel-head">
        <Dex pose="music" size={30} /><strong>Lyrics &amp; caption craft</strong>
        <span className="badge ghost">hook · prosody · phrase breaks</span>
      </div>
      <div className="music-controls">
        <label>Title <input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Song title" /></label>
        <label>Genre <select value={genre} aria-label="Lyric genre" onChange={(e) => setGenre(e.target.value as LyricGenre)}>
          {GENRES.map((g) => <option key={g}>{g}</option>)}
        </select></label>
        <label>Specific image <input value={image} onChange={(e) => setImage(e.target.value)} aria-label="Specific lyric image" /></label>
        <button className="mini-btn" onClick={() => setDraft(generateLyrics({
          title: title || 'Untitled', genre, seed: title, images: image ? [image] : [],
        }))}>✦ Draft lyrics</button>
      </div>
      <p className="muted">
        Best hook: <strong>{hooks[0]?.text}</strong> ({hooks[0]?.score}/100
        {hooks[0]?.warnings.length ? ` — ${hooks[0].warnings.join('; ')}` : ''})
        {' · '}{countSyllables(title)} syllables
      </p>
      {draft && (
        <div>
          {draft.sections.map((section) => (
            <div key={section.name}>
              <div className="sub-head"><strong>{section.name}</strong><span className="muted">rhyme {section.rhymeScheme}</span></div>
              {section.lines.map((line, i) => <p key={i} className="muted">{line}</p>)}
            </div>
          ))}
          {prosody && <p className="muted">Hook prosody {prosody.score}/100{prosody.issues.length ? ` — ${prosody.issues.map((i) => i.message).join('; ')}` : ' — sits cleanly on the beat'}</p>}
          {draft.warnings.map((w) => <p key={w} className="muted">⚠ {w}</p>)}
        </div>
      )}
      <div className="sub-head"><strong>Caption craft</strong><span className="muted">phrase-boundary line break, 9:16</span></div>
      <p className="muted">{sample.lines.join(' / ')}</p>
      {captionHooks[0] && <p className="muted">Hook caption: “{captionHooks[0].text}” ({captionHooks[0].score}/100)</p>}
    </section>
  )
}
