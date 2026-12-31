import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import DexSvg from './DexSvg'

/**
 * Dex — the 10xeditor mascot. A lime (#d4ff3a) + violet aperture/play-button
 * creature with headphones, a film-strip scarf, a colour-wheel cheek and a
 * glowing playhead tail. See docs/brand.md for usage guidelines.
 *
 * Raster poses in public/dex/*.webp are TRUE ALPHA cutouts (transparent
 * background, tight-cropped, de-fringed) — no rounded-square masking, Dex
 * floats on whatever surface hosts him. Motion is CSS transform/opacity
 * only: idle bob/breathe plus a signature move per pose (wave tilt,
 * clapper snap, colour-wheel spin, camera flash, DJ bounce + notes,
 * celebrate confetti, thinking playhead sweep, error droop). Animation
 * pauses off-screen / when the tab is hidden and is disabled under
 * prefers-reduced-motion (styles.css) and when `animated={false}`.
 * `interactive` adds hover perk-up + speech tip and click squash-stretch
 * with a confetti burst (keyboard: Enter/Space, focus shows the tip too).
 */
export type DexPose = 'wave' | 'director' | 'colour' | 'photo' | 'music' | 'celebrate' | 'thinking' | 'icon'
export type DexState = 'idle' | 'loading' | 'success' | 'error' | 'empty'

export interface DexProps {
  pose?: DexPose
  /** Rendered size in px (square box; cutout is contained, never cropped). */
  size?: number
  state?: DexState
  animated?: boolean
  /** Accessible label; omit for decorative use (aria-hidden). */
  label?: string
  className?: string
  /** Hover/focus perk-up + speech tip, click squash + confetti. */
  interactive?: boolean
  /** Speech-tip text for interactive Dex (defaults per pose). */
  tip?: string
}

const POSE_SRC: Record<DexPose, string> = {
  wave: '/dex/wave.webp',
  director: '/dex/director.webp',
  colour: '/dex/colour.webp',
  photo: '/dex/photo.webp',
  music: '/dex/music.webp',
  celebrate: '/dex/celebrate.webp',
  thinking: '/dex/director.webp',
  icon: '/dex/icon.webp',
}

const POSE_ALT: Record<DexPose, string> = {
  wave: 'Dex, the 10xeditor mascot, waving hello',
  director: 'Dex holding a clapperboard, directing the edit',
  colour: 'Dex holding glowing colour wheels',
  photo: 'Dex taking a photo with a camera',
  music: 'Dex DJing on turntables',
  celebrate: 'Dex celebrating with confetti',
  thinking: 'Dex thinking up an edit plan',
  icon: 'Dex, the 10xeditor mascot',
}

const POSE_TIP: Record<DexPose, string> = {
  wave: 'Hi! Describe the edit — I draft, you approve.',
  director: 'Video: cuts, captions, reframe, export.',
  colour: 'Colour: grade from a reference picture.',
  photo: 'Photo: cull and batch-grade in minutes.',
  music: 'Music: score, remix, duck under speech.',
  celebrate: 'Export done — that one is yours.',
  thinking: 'Planning the diff… restraint first.',
  icon: 'Local-first. Your media stays here.',
}

/** Pose implied by a state when the caller doesn't pick one. */
const STATE_POSE: Record<DexState, DexPose> = {
  idle: 'wave',
  loading: 'thinking',
  success: 'celebrate',
  error: 'icon',
  empty: 'wave',
}

const CONFETTI = ['#d4ff3a', '#7c3aed', '#ec4899', '#22d3ee', '#f59e0b', '#a78bfa', '#34d399', '#f472b6']

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  )
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setReduced(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return reduced
}

/** True while the element is on-screen and the tab is visible. */
function useOnScreen<T extends HTMLElement>() {
  const ref = useRef<T | null>(null)
  const [onScreen, setOnScreen] = useState(true)
  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    let intersecting = true
    const update = () => setOnScreen(intersecting && !document.hidden)
    const io = new IntersectionObserver(([entry]) => { intersecting = entry.isIntersecting; update() })
    io.observe(el)
    document.addEventListener('visibilitychange', update)
    return () => { io.disconnect(); document.removeEventListener('visibilitychange', update) }
  }, [])
  return { ref, onScreen }
}

export default function Dex({ pose, size = 64, state = 'idle', animated = true, label, className, interactive = false, tip }: DexProps) {
  const reducedMotion = usePrefersReducedMotion()
  const { ref, onScreen } = useOnScreen<HTMLSpanElement>()
  const motion = animated && !reducedMotion
  const effectivePose = pose ?? STATE_POSE[state]
  const celebrate = effectivePose === 'celebrate' || state === 'success'
  const style = { '--dex-size': `${size}px`, width: size, height: size } as CSSProperties
  const [imgFailed, setImgFailed] = useState(false)
  const [burst, setBurst] = useState(0)
  useEffect(() => { setImgFailed(false) }, [effectivePose])

  const poke = () => { if (motion) setBurst((b) => b + 1) }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); poke() }
  }

  return (
    <span
      ref={ref}
      className={`dex dex-${effectivePose} dex-state-${state}${motion ? ' dex-animated' : ''}${motion && !onScreen ? ' dex-paused' : ''}${interactive ? ' dex-interactive' : ''}${burst ? ' dex-poked' : ''}${className ? ` ${className}` : ''}`}
      style={style}
      role={interactive ? 'button' : label ? 'img' : undefined}
      aria-label={interactive ? (label ?? `${POSE_ALT[effectivePose]} — poke Dex`) : label}
      aria-hidden={!interactive && !label ? true : undefined}
      tabIndex={interactive ? 0 : undefined}
      onClick={interactive ? poke : undefined}
      onKeyDown={interactive ? onKey : undefined}
    >
      {imgFailed
        ? <DexSvg pose={effectivePose} size={size} animated={motion && onScreen} />
        : <img
            className="dex-img"
            src={POSE_SRC[effectivePose]}
            alt={label ?? ''}
            width={size}
            height={size}
            loading={size > 96 ? 'eager' : 'lazy'}
            draggable={false}
            onError={() => setImgFailed(true)}
          />}
      {motion && effectivePose === 'colour' && <span className="dex-wheel" aria-hidden />}
      {motion && effectivePose === 'photo' && <span className="dex-flash" aria-hidden />}
      {motion && effectivePose === 'music' && (
        <span className="dex-notes" aria-hidden><i>♪</i><i>♫</i><i>♪</i></span>
      )}
      {motion && (effectivePose === 'director' || effectivePose === 'photo') && (
        <span className="dex-frames" aria-hidden><i /><i /><i /></span>
      )}
      {motion && (celebrate || burst > 0) && (
        <span className="dex-confetti" key={burst} aria-hidden>
          {CONFETTI.map((c, i) => (
            <i key={i} style={{ '--dex-i': i, background: c } as CSSProperties} />
          ))}
        </span>
      )}
      {motion && state === 'loading' && <span className="dex-playhead" aria-hidden />}
      {state === 'error' && <span className="dex-error-badge" aria-hidden>!</span>}
      {interactive && <span className="dex-tip" aria-hidden>{tip ?? POSE_TIP[effectivePose]}</span>}
      <span className="dex-sr-only">{label ?? POSE_ALT[effectivePose]}</span>
    </span>
  )
}

/**
 * DexLoop — the generated 8s Dex animation (public/dex/dex-loop.webm/.mp4,
 * muted, poster fallback). Autoplays only when motion is welcome and the
 * element is on-screen in a visible tab; reduced-motion gets the poster.
 * The loop artwork has its own dark backdrop (video has no alpha here), so
 * it sits in a rounded tile — unlike the transparent pose cutouts.
 */
export function DexLoop({ size = 160, label = 'Dex, the 10xeditor mascot, bobbing and waving in a loop', className }: {
  size?: number; label?: string; className?: string
}) {
  const reducedMotion = usePrefersReducedMotion()
  const { ref, onScreen } = useOnScreen<HTMLSpanElement>()
  const videoRef = useRef<HTMLVideoElement | null>(null)
  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    if (onScreen && !reducedMotion) { void v.play().catch(() => {}) } else { v.pause() }
  }, [onScreen, reducedMotion])
  return (
    <span ref={ref} className={`dex-loop${className ? ` ${className}` : ''}`}
      style={{ width: size, height: size } as CSSProperties} role="img" aria-label={label}>
      {reducedMotion
        ? <img src="/dex/dex-loop-poster.webp" alt="" width={size} height={size} draggable={false} />
        : <video ref={videoRef} autoPlay muted loop playsInline preload="metadata"
            poster="/dex/dex-loop-poster.webp" width={size} height={size} aria-hidden>
            <source src="/dex/dex-loop.webm" type="video/webm" />
            <source src="/dex/dex-loop.mp4" type="video/mp4" />
          </video>}
    </span>
  )
}
