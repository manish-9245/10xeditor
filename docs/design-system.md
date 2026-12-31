# 10xeditor design system — Liquid Glass, pro-editor discipline

**“Precision instrument with a mascot heart.”** Apple-grade Liquid Glass for
the control layer; DaVinci-Resolve matte neutrality where colour is judged.
One-line rule: **footage brightest, Dex second, chrome third.**

Full research (palette, gradients, fonts, motion, budgets):
`DESIGN_RESEARCH.md` in the build workspace; this file is the shipped summary.

## Liquid Glass principles (iOS 26 / macOS Tahoe, web-approximated)

Apple's material is translucent, reflects/refracts its surroundings, adapts
its tint to content and light/dark appearance, and reacts with specular
highlights. Controls form a distinct functional layer floating above content;
geometry is concentric with window/hardware corners. We approximate on the web
with `backdrop-filter: blur + saturate + brightness`, layered specular inset
shadows, hairline rims and sheen gradients — no SVG refraction filters
(Chrome-only, costly, and they would distort over footage).

### Where glass goes — and where it never goes

| Glass (control/identity layer) | Matte neutral (content/judgement layer) |
|---|---|
| Floating top bar, studio switcher pill | Preview card + stage surround |
| Provider picker/menu, ⌘K palette | Timeline card, lanes, clips |
| Agent chat, inspector, packs cards | Scopes, waveform readouts |
| Floating transport over preview | Anything behind footage/grading |
| Toast, status bar pill, Dex chip | Caption safe-area guides |

Glass over media uses the **clear** variant only with a dark dimming layer
(transport: `rgba(12,12,24,.52–.62)`) and bold glyphs, per Apple guidance.
Everything else uses **regular** glass (more frosting, legible text).

### Tokens (in `apps/studio/src/styles.css`)

```css
--glass-regular:rgba(20,20,38,.58);        /* panels, bars */
--glass-regular-strong:rgba(18,18,34,.74); /* menus, palette, toast */
--glass-clear:rgba(255,255,255,.08);       /* over media + dimming */
--glass-filter:blur(20px) saturate(1.65) brightness(1.06);
--glass-edge:rgba(255,255,255,.28);        /* hairline rim */
--glass-specular:inset 0 1px 0 rgba(255,255,255,.38), /* top rim light */
  inset 0 -1px 0 rgba(255,255,255,.07),    /* bottom bounce */
  inset 1px 0 0 rgba(255,255,255,.10), inset -1px 0 0 rgba(255,255,255,.10);
--r-window:28px; --r-panel:22px; --r-inner:16px; --r-control:12px; --r-pill:999px;
--matte:#101016; /* grading surround — deliberately not glass */
```

- **Concentric radii:** outer radius = inner radius + padding
  (window 28 → panel 22 → inner 16 → control 12 → pill). Nested pack art uses
  `calc(var(--r-inner) - 4px)`.
- **Specular consistency:** one light source, top rim brightest on every
  glass surface; sheen gradient runs top-left → transparent.
- **Adaptive tint:** violet/lime sheen in chrome; studio accents stay
  identity punctuation (≤10% of a screen), Dex Lime `#d4ff3a` is the playhead
  and primary transport action; red is record/danger only.
- **Vibrant labels:** secondary text on glass is brightened (`#c9c6e4` /
  `#d6d3ef`) instead of flat muted grey, keeping WCAG AA over blurred aurora.
- **Typography:** Geist (UI/display) + Geist Mono (timecode), Inter/system
  fallback — SF-like discipline (tight tracking, optical weights) without
  embedding proprietary SF Pro. Fonts are OFL/self-hosted when bundled.
- **Motion:** springs for spatial moves (`cubic-bezier(.34,1.45,.64,1)`),
  calm fades for state; press = scale .92–.96 + brighten (interactive
  glass); palette/menus pop from their anchor. Timeline/playhead: zero
  decorative motion, 1:1 with time.
- **Floating chrome:** top bar and status bar are inset glass pills/bars;
  content scrolls under the top bar with an edge-fade strip; transport floats
  centred over the preview bottom; captions/Dex chip clear it (84px offset).

### Accessibility fallbacks (design inputs, not afterthoughts)

- `prefers-reduced-transparency` → solid `#17172a` (dark) / `#fff` (light),
  no backdrop-filter.
- `prefers-contrast: more` → glass opacity .9+, brighter rims/labels.
- `prefers-reduced-motion` → no pop/press-scale/hover-lift; Dex static.
- No `backdrop-filter` support → solid `#1b1b30` via `@supports`.
- Light appearance (`prefers-color-scheme: light`): white glass, violet-tinted
  shadows; preview/timeline remain dark matte islands for grading truth.
- Focus: 2px Dex-lime outline + offset; `scroll-padding-top` keeps focus
  clear of the floating bar. Targets ≥36px on primary glass controls.

### Performance budget

- `backdrop-filter` only on the chrome surfaces listed above; never animated,
  never over the preview canvas/timeline (the expensive, moving layers).
- Motion is transform/opacity only; `will-change` is not added for glass.
- Aurora backdrop is static gradients + one blurred layer behind chrome;
  it must never sit behind footage.
- If frame time regresses on low-end GPUs, first lever is `--glass-blur`
  20px → 14px, second is dropping saturate; do not add more blurred layers.

## Sources

- Apple Newsroom, Liquid Glass introduction (2025-06-09):
  https://www.apple.com/sk/newsroom/2025/06/apple-introduces-a-delightful-and-elegant-new-software-design/
- Apple HIG Materials / Liquid Glass rules (glass = control layer, regular vs
  clear, dimming layer, accessibility adaptations), summarised in research.
- Existing 10xeditor palette/type/motion research: `DESIGN_RESEARCH.md`.
