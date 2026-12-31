export type DexSvgPose = 'wave' | 'director' | 'colour' | 'photo' | 'music' | 'celebrate' | 'thinking' | 'icon'

/** Dex as pure inline SVG: a lime/violet aperture + play-button creature.
 *  Used as the fallback when raster webp poses fail to load, so Dex is
 *  never a broken image. Animation is CSS (bob / blink / wave / spin)
 *  and is disabled by prefers-reduced-motion in styles.css. */
export default function DexSvg({ pose = 'wave', size = 64, animated = true, label }: {
  pose?: DexSvgPose; size?: number; animated?: boolean; label?: string
}) {
  const uid = pose
  return (
    <svg className={`dexsvg dexsvg-${pose}${animated ? ' dexsvg-animated' : ''}`} width={size} height={size}
      viewBox="0 0 120 120" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <defs>
        <linearGradient id={`dex-body-${uid}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#d4ff3a" /><stop offset=".55" stopColor="#7ee787" /><stop offset="1" stopColor="#7c3aed" />
        </linearGradient>
        <linearGradient id={`dex-belly-${uid}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fffbe6" /><stop offset="1" stopColor="#e9e4ff" />
        </linearGradient>
      </defs>
      <g className="dexsvg-bob">
        {/* playhead tail */}
        <path d="M96 92 q16 4 14 -12" fill="none" stroke="#d4ff3a" strokeWidth="4" strokeLinecap="round" />
        <path d="M104 70 l10 8 -12 4 z" fill="#d4ff3a" />
        {/* headphones */}
        <path d="M28 52 a34 34 0 0 1 64 0" fill="none" stroke="#2a2150" strokeWidth="7" strokeLinecap="round" />
        <rect x="18" y="48" width="14" height="24" rx="7" fill="#7c3aed" />
        <rect x="88" y="48" width="14" height="24" rx="7" fill="#7c3aed" />
        <circle cx="25" cy="60" r="4" fill="#d4ff3a" /><circle cx="95" cy="60" r="4" fill="#d4ff3a" />
        {/* aperture body */}
        <circle cx="60" cy="62" r="38" fill={`url(#dex-body-${uid})`} stroke="#241a4d" strokeWidth="3" />
        <g stroke="#241a4d" strokeWidth="2.4" opacity=".55">
          <path d="M60 24 L74 48 M93 44 L70 56 M93 82 L68 72 M60 100 L46 76 M27 82 L50 68 M27 44 L52 52" />
        </g>
        <ellipse cx="60" cy="76" rx="22" ry="19" fill={`url(#dex-belly-${uid})`} opacity=".92" />
        {/* eyes (blink) */}
        <g className="dexsvg-eyes">
          <circle cx="47" cy="56" r="6.5" fill="#fff" /><circle cx="73" cy="56" r="6.5" fill="#fff" />
          <circle cx="48" cy="57" r="3.4" fill="#1b1438" /><circle cx="74" cy="57" r="3.4" fill="#1b1438" />
          <circle cx="49.4" cy="55.4" r="1.2" fill="#fff" /><circle cx="75.4" cy="55.4" r="1.2" fill="#fff" />
        </g>
        {/* play-button nose / mouth */}
        {pose === 'celebrate'
          ? <path d="M50 70 q10 10 20 0 q-3 12 -10 12 q-7 0 -10 -12" fill="#1b1438" />
          : <path d="M54 67 l14 7 -14 7 z" fill="#241a4d" stroke="#d4ff3a" strokeWidth="1.6" strokeLinejoin="round" />}
        {/* colour-wheel cheek */}
        <g className="dexsvg-wheel" style={{ transformOrigin: '86px 72px' }}>
          <circle cx="86" cy="72" r="8" fill="#fff" stroke="#241a4d" strokeWidth="2" />
          <path d="M86 64 a8 8 0 0 1 7 4 l-7 4 z" fill="#ec4899" /><path d="M93 68 a8 8 0 0 1 -2 9 l-5 -5 z" fill="#f59e0b" />
          <path d="M91 77 a8 8 0 0 1 -10 0 l5 -5 z" fill="#22d3ee" /><path d="M81 77 a8 8 0 0 1 -2 -9 l7 4 z" fill="#7c3aed" />
        </g>
        <circle cx="34" cy="72" r="5" fill="#f9a8d4" opacity=".8" />
        {/* film-strip scarf */}
        <path d="M34 94 q26 12 52 0 l-3 10 q-23 9 -46 0 z" fill="#241a4d" />
        {[42, 54, 66, 78].map((x) => <rect key={x} x={x} y="97" width="7" height="5" rx="1" fill="#d4ff3a" />)}
        {/* arms / props per pose */}
        {(pose === 'wave' || pose === 'celebrate' || pose === 'icon') && (
          <g className="dexsvg-arm" style={{ transformOrigin: '94px 62px' }}>
            <path d="M94 62 q16 -6 18 -20" fill="none" stroke="#241a4d" strokeWidth="6" strokeLinecap="round" />
            <circle cx="113" cy="40" r="6" fill="#d4ff3a" stroke="#241a4d" strokeWidth="2.4" />
          </g>
        )}
        {pose === 'director' && (<g>
          <rect x="78" y="78" width="36" height="24" rx="3" fill="#1b1438" stroke="#d4ff3a" strokeWidth="2" />
          <path d="M78 78 l36 -8 2 8 -36 6 z" fill="#fff" /><path d="M84 74 l6 6 M96 71 l6 6 M108 69 l5 5" stroke="#1b1438" strokeWidth="3" />
          <path d="M84 88 h24 M84 95 h16" stroke="#d4ff3a" strokeWidth="2.4" strokeLinecap="round" />
        </g>)}
        {pose === 'photo' && (<g>
          <rect x="76" y="76" width="38" height="26" rx="5" fill="#241a4d" stroke="#d4ff3a" strokeWidth="2" />
          <circle cx="95" cy="89" r="8" fill="#22d3ee" stroke="#fff" strokeWidth="2.4" /><circle cx="95" cy="89" r="3.4" fill="#1b1438" />
          <circle cx="108" cy="81" r="2.4" fill="#f43f5e" />
        </g>)}
        {pose === 'music' && (<g fill="#d4ff3a" fontSize="17" fontWeight="800">
          <text x="96" y="34" className="dexsvg-note">♪</text><text x="6" y="30" fill="#c4b5fd" className="dexsvg-note d1">♫</text>
          <circle cx="92" cy="92" r="14" fill="#1b1438" stroke="#ec4899" strokeWidth="2.4" /><circle cx="92" cy="92" r="4" fill="#d4ff3a" />
        </g>)}
        {pose === 'colour' && (<g>
          <circle cx="16" cy="88" r="11" fill="#ec4899" opacity=".9" /><circle cx="104" cy="88" r="11" fill="#22d3ee" opacity=".9" />
        </g>)}
        {pose === 'thinking' && (<g fill="#fff">
          <circle cx="98" cy="30" r="11" opacity=".95" /><circle cx="88" cy="42" r="6" opacity=".9" /><circle cx="82" cy="50" r="3.4" opacity=".85" />
          <circle cx="92" cy="30" r="2.2" fill="#7c3aed" /><circle cx="98" cy="30" r="2.2" fill="#ec4899" /><circle cx="104" cy="30" r="2.2" fill="#f59e0b" />
        </g>)}
        {pose === 'celebrate' && (<g>
          {[[14, 26, '#ec4899'], [104, 18, '#22d3ee'], [24, 12, '#f59e0b'], [92, 44, '#d4ff3a']].map(([x, y, c], i) => (
            <rect key={i} x={Number(x)} y={Number(y)} width="6" height="9" rx="1.5" fill={String(c)} transform={`rotate(${i * 37} ${x} ${y})`} className="dexsvg-confetti" />
          ))}
        </g>)}
      </g>
    </svg>
  )
}
