# 10xeditor design system — Liquid Glass, pro-editor discipline

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-colour.svg" width="48" height="46" style="max-width:100%;height:auto" alt="Dex holding colour wheels" /></p>

> **Purpose:** Liquid Glass control layer over matte judgement surfaces: tokens, motion, accessibility, performance budgets.
>
> [← Docs index](README.md) · [Project README](../README.md)


**“Precision instrument with a mascot heart.”** Translucent "liquid glass"
for the control layer; matte neutrality where colour is judged.
One-line rule: **footage brightest, Dex second, chrome third.**

This file is the shipped summary of the design research (palette,
gradients, fonts, motion, budgets); the research notes themselves are
not part of this repository.

## Liquid Glass principles (web-approximated)

The material is translucent, reflects/refracts its surroundings, adapts
its tint to content and light/dark appearance, and reacts with specular
highlights. Controls form a distinct functional layer floating above content;
geometry is concentric with window/hardware corners. We approximate on the web
with `backdrop-filter: blur + saturate + brightness`, layered specular inset
shadows, hairline rims and sheen gradients — no SVG refraction filters
(single-engine, costly, and they would distort over footage).

### Where glass goes — and where it never goes

| Glass (control/identity layer) | Matte neutral (content/judgement layer) |
|---|---|
| Floating top bar, studio switcher pill | Preview card + stage surround |
| Provider picker/menu, ⌘K palette | Timeline card, lanes, clips |
| Agent chat, inspector, packs cards | Scopes, waveform readouts |
| Floating transport over preview | Anything behind footage/grading |
| Toast, status bar pill, Dex chip | Caption safe-area guides |

Glass over media uses the **clear** variant only with a dark dimming layer
(transport: `rgba(12,12,24,.52–.62)`) and bold glyphs.
Everything else uses **regular** glass (more frosting, legible text).

### Tokens (in `apps/studio/src/styles.css`)

```css
:root{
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
}
/* Gradient text — display headlines only, never UI labels */
.grad-text{background:linear-gradient(115deg,#d4ff3a,#22d3ee 55%,#8b5cf6);
  -webkit-background-clip:text;background-clip:text;color:transparent}
/* Mono/timecode roles always use tabular figures, whatever the UI font
   feature settings disable elsewhere. */
.mono,.timecode{font-variant-numeric:tabular-nums}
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
  fallback — tight tracking, optical weights, without embedding any
  proprietary system font. Fonts are OFL/self-hosted when bundled.
- **Motion:** springs for spatial moves (`cubic-bezier(.34,1.45,.64,1)`),
  calm fades for state; press = scale .92–.96 + brighten (interactive
  glass); palette/menus pop from their anchor. Timeline/playhead: zero
  decorative motion, 1:1 with time.
- **Floating chrome:** top bar and status bar are inset glass pills/bars;
  content scrolls under the top bar with an edge-fade strip; transport floats
  centred over the preview bottom; captions/Dex chip clear it (84px offset).

### Accessibility fallbacks (design inputs, not afterthoughts)

- Reduced transparency: `prefers-reduced-transparency` is not Baseline,
  so browsers that don't support it would ignore an opt-out and leave
  glass translucent. The opaque style (`#17172a` dark / `#fff` light, no
  backdrop-filter) is therefore the **default**, and glass is enabled
  only inside `@media (prefers-reduced-transparency: no-preference)`
  (plus the `@supports` check below). Unsupported browsers then get the
  opaque style, never translucent glass the user asked to reduce.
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

- Platform human-interface guidelines for translucent materials
  (glass = control layer, regular vs clear, dimming layer, accessibility
  adaptations), summarised from the 2025 design research.
- Existing 10xeditor palette/type/motion research (not shipped in this
  repository; this file is the summary).

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.
