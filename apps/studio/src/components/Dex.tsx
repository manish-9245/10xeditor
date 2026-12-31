import { useEffect, useState, type CSSProperties } from 'react'
import DexSvg from './DexSvg'

/**
 * Dex — the 10xeditor mascot. A lime (#d4ff3a) + violet aperture/play-button
 * creature with headphones, a film-strip scarf, a colour-wheel cheek and a
 * glowing playhead tail. See docs/brand.md for usage guidelines.
 *
 * Raster poses live in public/dex/*.webp (cropped from
 * assets/dex-character-sheet.webp). Motion is CSS transform/opacity only —
 * no blink overlay (impossible on raster); instead bobbing, waving tilt,
 * a spinning conic colour-wheel badge, floating notes/film frames, a
 * confetti burst and a playhead sweep for loading. All animation is
 * disabled under prefers-reduced-motion (see styles.css) and when
 * `animated={false}`.
 */
export type DexPose = 'wave' | 'director' | 'colour' | 'photo' | 'music' | 'celebrate' | 'thinking' | 'icon'
export type DexState = 'idle' | 'loading' | 'success' | 'error' | 'empty'

export interface DexProps {
  pose?: DexPose
  /** Rendered size in px (square). */
  size?: number
  state?: DexState
  animated?: boolean
  /** Accessible label; omit for decorative use (aria-hidden). */
  label?: string
  className?: string
}

const POSE_SRC: Record<DexPose, string> = {
  wave: '/dex/wave.webp',
  director: '/dex/director.webp',
  colour: '/dex/colour.webp',
  photo: '/dex/photo.webp',
  music: '/dex/music.webp',
  celebrate: '/dex/celebrate.webp',
  thinking: '/dex/director.webp',
  icon: '/dex-icon.webp',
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

export default function Dex({ pose, size = 64, state = 'idle', animated = true, label, className }: DexProps) {
  const reducedMotion = usePrefersReducedMotion()
  const motion = animated && !reducedMotion
  const effectivePose = pose ?? STATE_POSE[state]
  const celebrate = effectivePose === 'celebrate' || state === 'success'
  const style = { '--dex-size': `${size}px`, width: size, height: size } as CSSProperties
  const [imgFailed, setImgFailed] = useState(false)
  useEffect(() => { setImgFailed(false) }, [effectivePose])

  return (
    <span
      className={`dex dex-${effectivePose} dex-state-${state}${motion ? ' dex-animated' : ''}${className ? ` ${className}` : ''}`}
      style={style}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {imgFailed
        ? <DexSvg pose={effectivePose} size={size} animated={motion} />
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
      {motion && effectivePose === 'music' && (
        <span className="dex-notes" aria-hidden><i>♪</i><i>♫</i><i>♪</i></span>
      )}
      {motion && (effectivePose === 'director' || effectivePose === 'photo') && (
        <span className="dex-frames" aria-hidden><i /><i /><i /></span>
      )}
      {motion && celebrate && (
        <span className="dex-confetti" aria-hidden>
          {CONFETTI.map((c, i) => (
            <i key={i} style={{ '--dex-i': i, background: c } as CSSProperties} />
          ))}
        </span>
      )}
      {motion && state === 'loading' && <span className="dex-playhead" aria-hidden />}
      {state === 'error' && <span className="dex-error-badge" aria-hidden>!</span>}
      <span className="dex-sr-only">{label ?? POSE_ALT[effectivePose]}</span>
    </span>
  )
}
