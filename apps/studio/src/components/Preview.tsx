import { useEffect, useRef, useState } from 'react'
import { fmtTime, gradeFilter, useStudio } from '../store'
import {
  assetContentUrl, ensureDaemonProject, importedAssetForClip,
  transcribeAsset, uploadAsset, type ImportedAsset,
} from '../api'
import { photoFilter } from './PhotoStudio'
import Dex from './Dex'

/**
 * Program monitor. Real imported media plays in a real <video>/<audio>
 * element (daemon Range-served bytes) synced to the timeline playhead:
 * the media element is the playback clock, scrubbing seeks it, and the
 * clip under the playhead decides the source + source offset. The
 * animated canvas scene is only the labelled synthetic demo fallback
 * shown before anything is imported.
 */
export default function Preview() {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const {
    mode, playhead, playing, togglePlay, seek, captionsOn, safeAreas, grade, set,
    tick, aspect, captionStyle, showBefore, photo, photoPreset, bpm, musicKey,
    duration, captions, tracks, mediaAssets, activeAssetId, importMediaAsset,
    setMediaDuration, setTranscriptFromWhisper, showToast,
  } = useStudio()

  // The clip under the playhead on the picture track decides what plays.
  const pictureTrack = tracks.video.find((tr) => tr.id === 'v1')
  const clipAtPlayhead = pictureTrack?.clips.find(
    (c) => playhead >= c.start && playhead < c.start + c.duration,
  ) ?? pictureTrack?.clips[0]
  const clipAsset = clipAtPlayhead ? importedAssetForClip(clipAtPlayhead.id) : undefined
  const activeAsset: ImportedAsset | undefined =
    (mode === 'video' || mode === 'colour' ? clipAsset : undefined)
    ?? mediaAssets.find((a) => a.id === activeAssetId)
  const realVideo = activeAsset?.kind === 'video' ? activeAsset : undefined
  const realAudio = activeAsset?.kind === 'audio' ? activeAsset : undefined
  const realImage = activeAsset?.kind === 'image' ? activeAsset : undefined
  const hasRealMedia = Boolean(realVideo || realAudio || realImage)
  // Source time for the clip under the playhead (clip start + source-in).
  const sourceOffset = clipAtPlayhead && clipAsset?.id === realVideo?.id
    ? Math.max(0, playhead - clipAtPlayhead.start)
    : playhead

  // Playback clock: rAF only for the synthetic demo / still image. With
  // real video/audio the media element drives the playhead (timeupdate).
  useEffect(() => {
    if (!playing || realVideo || realAudio) return
    let raf = 0; let last = performance.now()
    const loop = (now: number) => { tick((now - last) / 1000); last = now; raf = requestAnimationFrame(loop) }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [playing, tick, realVideo, realAudio])

  // Sync transport -> media element (play/pause + seek on drift).
  useEffect(() => {
    const el = videoRef.current ?? audioRef.current
    if (!el || !(realVideo || realAudio)) return
    if (Math.abs(el.currentTime - sourceOffset) > (playing ? 0.75 : 0.05)) {
      try { el.currentTime = sourceOffset } catch { /* metadata not ready yet */ }
    }
    if (playing && el.paused) void el.play().catch(() => set({ playing: false }))
    if (!playing && !el.paused) el.pause()
    // sourceOffset changes every timeupdate; only transport changes belong here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, realVideo?.id, realAudio?.id])

  // Scrubbing while paused (or a big jump while playing) seeks the element.
  useEffect(() => {
    const el = videoRef.current ?? audioRef.current
    if (!el || !(realVideo || realAudio)) return
    if (Math.abs(el.currentTime - sourceOffset) > (playing ? 0.75 : 0.05)) {
      try { el.currentTime = sourceOffset } catch { /* metadata not ready yet */ }
    }
  }, [playhead, sourceOffset, playing, realVideo, realAudio])

  const onTimeUpdate = (el: HTMLMediaElement) => {
    if (!playing) return
    const clipStart = clipAtPlayhead && clipAsset?.id === realVideo?.id ? clipAtPlayhead.start : 0
    const t = clipStart + el.currentTime
    if (Math.abs(t - playhead) > 0.03) set({ playhead: Math.min(duration, t) })
  }
  const onEnded = () => set({ playing: false, playhead: duration })
  const onLoadedMetadata = (el: HTMLMediaElement, asset: ImportedAsset) => {
    if (Number.isFinite(el.duration)) setMediaDuration(asset.id, el.duration)
    try { el.currentTime = sourceOffset } catch { /* ignore */ }
    if (playing) void el.play().catch(() => set({ playing: false }))
  }

  const importFile = async (file: File | undefined) => {
    if (!file || importing) return
    setImporting(true)
    try {
      const projectId = await ensureDaemonProject()
      if (projectId) set({ daemonProjectId: projectId, daemonOnline: true })
      const result = await uploadAsset(file, projectId ?? undefined)
      if (result.ok && result.asset) {
        importMediaAsset(result.asset)
        if (result.via === 'daemon') set({ daemonOnline: true })
        showToast(result.detail)
      } else {
        showToast(result.detail)
      }
    } finally {
      setImporting(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const transcribe = async () => {
    if (!activeAsset || activeAsset.localOnly || transcribing) return
    setTranscribing(true)
    try {
      const result = await transcribeAsset(activeAsset.id)
      if (result.available && result.cues.length) {
        setTranscriptFromWhisper(result.cues, result.words)
        showToast(`${result.detail} · ${result.cues.length} caption cues`)
      } else {
        showToast(result.detail)
      }
    } finally { setTranscribing(false) }
  }

  // Synthetic demo scene — only when no real media is imported.
  useEffect(() => {
    if (hasRealMedia) return
    const canvas = canvasRef.current; if (!canvas) return
    const ctx = canvas.getContext('2d'); if (!ctx) return
    const { width: w, height: h } = canvas
    const t = playhead
    const hue = mode === 'music' ? 285 : mode === 'photo' ? 32 : mode === 'colour' ? 190 : 232

    const sky = ctx.createLinearGradient(0, 0, w, h)
    sky.addColorStop(0, `hsl(${hue + Math.sin(t / 4) * 24} 72% 20%)`)
    sky.addColorStop(0.55, `hsl(${hue + 55} 78% 38%)`)
    sky.addColorStop(1, `hsl(${hue + 115} 85% 52%)`)
    ctx.fillStyle = sky; ctx.fillRect(0, 0, w, h)

    const frac = Math.min(1, t / Math.max(1, duration))
    const sx = w * (0.2 + 0.6 * frac), sy = h * (0.62 - 0.3 * Math.sin(frac * Math.PI))
    const glow = ctx.createRadialGradient(sx, sy, 4, sx, sy, 150)
    glow.addColorStop(0, 'rgba(255,236,190,.95)'); glow.addColorStop(0.25, 'rgba(255,190,120,.55)'); glow.addColorStop(1, 'rgba(255,190,120,0)')
    ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(sx, sy, 150, 0, Math.PI * 2); ctx.fill()
    ctx.fillStyle = '#fff3d6'; ctx.beginPath(); ctx.arc(sx, sy, 34, 0, Math.PI * 2); ctx.fill()

    for (let layer = 0; layer < 3; layer++) {
      ctx.beginPath(); ctx.moveTo(0, h)
      for (let x = 0; x <= w; x += 8) {
        const base = h * (0.58 + layer * 0.13)
        const y = mode === 'music'
          ? base - Math.abs(Math.sin(x / 26 + t * 3 + layer)) * 52 * (1 - layer * 0.22)
          : base - (Math.sin(x / 90 + layer * 2 + t / 6) * 34 + Math.sin(x / 31 + layer) * 14)
        ctx.lineTo(x, y)
      }
      ctx.lineTo(w, h); ctx.closePath()
      ctx.fillStyle = `hsla(${hue + layer * 28} 65% ${13 + layer * 5}% / ${0.72 + layer * 0.1})`
      ctx.fill()
    }
    ctx.fillStyle = 'rgba(255,255,255,.75)'
    for (let i = 0; i < 70; i++) {
      const x = ((i * 137.5) % w), y = ((i * 89.3) % (h * 0.5))
      ctx.globalAlpha = 0.25 + ((i * 7) % 10) / 16
      ctx.fillRect(x, y, 2, 2)
    }
    ctx.globalAlpha = 1
  }, [playhead, mode, duration, hasRealMedia])

  const caption = captions.find(([a, b]) => playhead >= a && playhead < b)?.[2]
  // BEFORE is a Colour-studio comparison: it must not ungrade other modes.
  const before = showBefore && mode === 'colour'
  const filter = mode === 'photo' ? photoFilter(photoPreset, photo) : gradeFilter(grade, before)
  const aspectCss = aspect.replace(':', ' / ')
  const stageWidth = aspect === '9:16' ? 'min(400px,100%)' : aspect === '4:5' ? 'min(560px,100%)' : aspect === '1:1' ? 'min(620px,100%)' : '100%'
  const mediaStyle = {
    width: '100%', height: '100%', display: 'block',
    objectFit: 'contain' as const, background: '#000', filter,
  }
  const title = activeAsset
    ? activeAsset.name
    : mode === 'photo' ? 'IMG_2041.RAW · demo' : mode === 'music' ? 'untitled-loop.wav · demo' : 'launch-film_v3 · demo'

  return (
    <section className="preview-card" aria-label="Preview">
      <div className="preview-head">
        <span className="rec"><i /> {mode.toUpperCase()} · {title}</span>
        <span className="preview-tools">
          <button onClick={() => fileRef.current?.click()} disabled={importing}>
            {importing ? 'Importing…' : 'Import media'}
          </button>
          <input
            ref={fileRef} type="file" hidden
            accept="video/*,audio/*,image/*,.mkv,.mov,.m4v,.flac,.aac"
            aria-label="Import media file"
            onChange={(e) => void importFile(e.target.files?.[0])}
          />
          {activeAsset && !activeAsset.localOnly && activeAsset.kind !== 'image' && (
            <button onClick={() => void transcribe()} disabled={transcribing}>
              {transcribing ? 'Transcribing…' : 'Transcribe · whisper'}
            </button>
          )}
          <button className={captionsOn ? 'on' : ''} onClick={() => set({ captionsOn: !captionsOn })}>CC</button>
          <button className={safeAreas ? 'on' : ''} onClick={() => set({ safeAreas: !safeAreas })}>Safe areas</button>
          <span className="badge">
            {activeAsset
              ? activeAsset.localOnly ? 'local preview only · daemon offline' : `real media · ${activeAsset.id}`
              : 'synthetic demo scene'}
          </span>
          <span className="badge">{aspect} · local</span>{before && <span className="badge before-badge">BEFORE</span>}
        </span>
      </div>

      <div
        className="stage"
        style={{
          aspectRatio: aspectCss, width: stageWidth, marginInline: 'auto',
          outline: dragOver ? '2px dashed #d4ff3a' : undefined, outlineOffset: -8,
        }}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault(); setDragOver(false)
          void importFile(e.dataTransfer.files?.[0])
        }}
      >
        {realVideo ? (
          <video
            key={realVideo.id}
            ref={videoRef}
            src={assetContentUrl(realVideo)}
            style={mediaStyle}
            playsInline
            preload="auto"
            aria-label={`Program monitor: ${realVideo.name}`}
            onTimeUpdate={(e) => onTimeUpdate(e.currentTarget)}
            onLoadedMetadata={(e) => onLoadedMetadata(e.currentTarget, realVideo)}
            onEnded={onEnded}
            onClick={togglePlay}
          />
        ) : realImage ? (
          <img
            key={realImage.id}
            src={assetContentUrl(realImage)}
            alt={realImage.name}
            style={mediaStyle}
          />
        ) : (
          <canvas ref={canvasRef} width={960} height={540} style={{ filter }} aria-label="Program monitor (synthetic demo scene — import media for real footage)" />
        )}
        {realAudio && (
          <audio
            key={realAudio.id}
            ref={audioRef}
            src={assetContentUrl(realAudio)}
            preload="auto"
            aria-label={`Audio monitor: ${realAudio.name}`}
            onTimeUpdate={(e) => onTimeUpdate(e.currentTarget)}
            onLoadedMetadata={(e) => onLoadedMetadata(e.currentTarget, realAudio)}
            onEnded={onEnded}
          />
        )}
        {!before && mode !== 'photo' && <div className="vignette" style={{ opacity: grade.vignette / 130 }} />}
        {safeAreas && <><div className="safe safe-action" /><div className="safe safe-title" /><span className="safe-label">9:16 safe</span></>}
        {!hasRealMedia && mode === 'video' && playhead < 3.6 && <div className="hook-title">I rebuilt it<br />in a weekend ✦</div>}
        {mode === 'music' && <div className="hook-title small">{musicKey} · {bpm} BPM · lo-fi</div>}
        {captionsOn && caption && mode !== 'photo' && <div className={`caption cs-${captionStyle}`} key={caption}>{caption}</div>}
        {!playing && (
          <div className="preview-dex">
            <Dex pose="director" size={44} state="empty" label="Dex the director, ready when you are" />
            {hasRealMedia
              ? `${activeAsset?.name} loaded — press play, scrub, or ask Dex to edit`
              : 'Dex is ready — press play, or drop footage to start (synthetic demo until you import)'}
          </div>
        )}
        <button className="stage-play" onClick={togglePlay} aria-label={playing ? 'Pause' : 'Play'}>{playing ? '❚❚' : '▶'}</button>
        <div className="transport glass-transport">
        <button onClick={() => seek(0)} aria-label="Back to start">⏮</button>
        <button className="play" onClick={togglePlay} aria-label={playing ? 'Pause' : 'Play'}>{playing ? '❚❚' : '▶'}</button>
        <button onClick={() => seek(duration)} aria-label="Go to end">⏭</button>
        <strong>{fmtTime(playhead)}</strong><span>/ {fmtTime(duration)}</span>
        <input aria-label="Scrub" type="range" min={0} max={duration} step={0.05} value={Math.min(playhead, duration)} onChange={(e) => seek(Number(e.target.value))} />
          <span className="badge ghost">Space = play · ⌘K = commands</span>
        </div>
      </div>

    </section>
  )
}
