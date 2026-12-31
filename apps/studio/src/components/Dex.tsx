import { useEffect, useState, type CSSProperties } from 'react'
import DexSvg from './DexSvg'

/**
 * Dex — the 10xeditor mascot. A lime (#d4ff3a) + violet aperture/play-button
 * creature with headphones, a film-strip scarf, a colour-wheel cheek and a
 * glowing playhead tail. See docs/brand.md for usage guidelines.
 *
 * The UI mascot is the inline SVG Dex (DexSvg): transparent background,
 * true per-part animation (bob, blink, waving arm, spinning colour wheel,
 * floating notes, confetti) via CSS — no baked square edges anywhere.
 * Raster exports in assets/dex-*.webp (transparent, rendered from the
 * same SVG) exist for docs/README/store art. All animation is disabled
 * under prefers-reduced-motion (see styles.css) and when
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
  const style = { '--dex-size': `${size}px`, width: size, height: size } as CSSProperties

  return (
    <span
      className={`dex dex-${effectivePose} dex-state-${state}${motion ? ' dex-animated' : ''}${className ? ` ${className}` : ''}`}
      style={style}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <DexSvg pose={effectivePose} size={size} animated={motion} label={label} />
      {motion && state === 'loading' && <span className="dex-playhead" aria-hidden />}
      {state === 'error' && <span className="dex-error-badge" aria-hidden>!</span>}
      <span className="dex-sr-only">{label ?? POSE_ALT[effectivePose]}</span>
    </span>
  )
}
