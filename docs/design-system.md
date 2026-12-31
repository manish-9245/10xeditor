# 10xeditor design research — gradients, palettes, fonts, motion, product craft

Date: 2026-12-31. Scope: open-source, local-first AI media studio (Video / Photo / Colour / Music), mascot **Dex** (lime `#d4ff3a` + violet), dark, fancy, blazing-fast web UI. No GitHub changes made for this research.

## Executive decision

**“Precision instrument with a mascot heart.”**

- **Chrome:** Linear/Raycast discipline — near-black blue-violet canvas, achromatic hierarchy, hairline borders, one accent doing punctuation, not decoration.
- **Personality:** Arc + Dex — aurora gradients and a living mascot, but rationed to identity moments (studio switcher, empty states, agent, export success, onboarding), never behind the preview or timeline where colour judgement happens.
- **Colour judgement:** DaVinci Resolve rule — the grading/preview surround stays matte neutral graphite; saturated chrome biases skin/sky/shadow judgement.
- **System:** Radix-style 12-step role scales + OKLCH authoring + semantic tokens (Material 3 / Apple HIG lesson: style by role, never raw hex in components).
- **Motion:** Material 3 Expressive springs for spatial movement; calm opacity/colour; Dex gets the bounce, the timeline gets none.
- **Type:** Geist (display/UI) + Geist Mono (timecode/data), OFL, self-hosted variable. Inter Variable is the safe fallback/alternative. Instrument Serif only as an editorial accent on marketing/packs, never in the editor chrome.

One-line rule for every screen: **the footage is the brightest, most saturated thing in the room; Dex is second; chrome is third.**

---

## 1. What the references actually teach

### Linear — darkness as native medium
Near-black `#08090a`, panels `#0f1011`/`#141516`, text `#f7f8f8`, secondary `#8a8f98`, borders `rgba(255,255,255,.05–.08)`, single indigo-violet accent `#5e6ad2`/`#7170ff`. Inter Variable at optical weights 400/510/590, aggressive negative tracking at display sizes, mono for technical labels. Marketing chrome is grayscale; saturated colour lives inside product UI.
**Steal:** luminance hierarchy instead of colour hierarchy; 510-ish medium weight; hairlines; accent rationing.
**Don't steal:** total achromaticity — 10xeditor is a colour product with a mascot; it needs controlled chroma.

### Raycast — tactile glass instrument
Near-black blue `#07080a`, graphite surfaces, red `#ff6363` as punctuation, Inter with slightly positive tracking on body, multi-layer inset shadows simulating pressable macOS glass/keycaps, low-opacity radial blue/violet blooms behind frosted surfaces, near-white primary buttons.
**Steal:** inset highlight + layered shadow recipe; keyboard-key styling for ⌘K/shortcuts; radial bloom atmosphere at ≤12% opacity; inverted near-white/lime primary CTA.
**Don't steal:** red accent (collides with record/danger in a media app).

### Arc — gradient as identity, mascot as warmth
Aurora/prismatic gradients (violet–fuchsia, peach–coral, mint–cyan) as spatial identity, frosted glass over gradient, squircle radii 12–16px, pill tags, hand-illustrated mascot (Pip) in empty states/onboarding, Inter chrome + editorial serif marketing.
**Steal:** per-studio gradient identity; Dex in empty/onboarding moments exactly like Pip; glass only over atmosphere, not over media.
**Don't steal:** gradient everywhere — in an editor it fights the footage and kills colour accuracy.

### Figma — dense pro canvas, tiny type, white primary
Near-black canvas, charcoal cards, hairline borders, Inter 11–13px at 450/550 weights in-app, white primary buttons, lime reserved for special CTAs, node wires colour-coded by type.
**Steal:** 11–13px dense UI register; colour-coded node/port types for grade/photo graphs; lime = special action.
**Don't steal:** grey-on-grey low contrast; 10xeditor must beat it on accessibility.

### DaVinci Resolve — neutral grading room
Matte graphite, hairline pane dividers, chrome starved of colour so thumbnails/waveforms/scopes supply it; one red playhead/page underline; pages (Edit/Colour/Fairlight) rearrange panes on one desk; colour page = viewer centre, gallery/stills, node editor, thumbnail timeline, wheels/curves/qualifier/window palettes, scopes (waveform/parade/vectorscope/histogram).
**Steal:** neutral surround for preview/colour; single playhead colour; studio-as-page model; scopes always one click away; node graph for grades.
**Don't steal:** intimidation density as default — progressive disclosure (Dex/agent first, pro palettes on demand).

### CapCut vs Descript — two editing models, both needed
Descript: transcript is the editing surface (delete words = cut media), captions from corrected transcript, agent co-editor. CapCut: visual multi-track timeline, templates/effects, bold animated word-by-word captions for vertical social.
**Steal:** transcript + timeline as synced views of one IR (not two products); caption style packs from CapCut energy with Descript accuracy; agent diff review.
**Don't steal:** template-store clutter in the core editor; keep it in Packs.

### Teenage Engineering — restraint and pictograms
Near-monochrome, hairlines, tiny labels vs huge display, one rationed accent, geometric pictograms, product as only rich object.
**Steal:** pictogram studio icons, tiny mono metadata labels, catalog-style packs gallery, confidence to leave empty space.
**Don't steal:** weight-100 body type (accessibility failure at UI sizes) or zero radius (Dex is round; the UI should rhyme).

### Apple HIG — semantic, adaptive, deferential
Clarity/deference/depth; semantic colours adapting to dark/light/increased contrast; materials/vibrancy in control layer, not content layer; 44pt targets; contrast 4.5:1 normal / 3:1 large; reduce-motion/transparency honoured; media apps may justify permanent dark appearance.
**Steal:** semantic tokens, glass only in control layer, accessibility settings as design inputs.
**Don't steal:** SF Pro for web embedding (proprietary, OS-only) — use it only as system fallback.

### Material 3 Expressive — springs, shape, emphasized type
Seed colour → tonal palettes → semantic roles; higher saturation/tonal contrast; spring physics (spatial specs bounce, effects/colour/opacity stay calm); emphasized type styles; shape as state/emphasis.
**Steal:** spring tokens, role-based colour, one emphasized element per screen.
**Don't steal:** Pixel look, ripple, or shape soup in a pro timeline.

### Radix Colors + OKLCH — colour science
Radix: 12 steps per hue with fixed jobs (1–2 backgrounds, 3–5 component bg, 6–8 borders/focus, 9–10 solid, 11 low-contrast text, 12 high-contrast text), separate hand-calibrated dark scales, APCA targets, P3 upgrades, alpha variants; lime/yellow solids take dark text. OKLCH: perceptually uniform lightness, predictable ramps by stepping L, vivid gradients via `in oklch` interpolation avoiding muddy sRGB midpoints, Display-P3 headroom.
**Decision:** author tokens in OKLCH, ship hex fallbacks, structure scales Radix-style, verify with WCAG ratios (legal) + APCA (perceptual sanity).

---

## 2. Palette tokens

Brand anchors (fixed): **Dex Lime `#d4ff3a`**, **Dex Violet `#7c3aed`** (deep) / `#a78bfa` (bright on dark). Neutrals are violet-tinted near-blacks, never pure black in chrome (pure black reserved for preview letterbox).

### Dark (primary theme)
```css
:root, [data-theme="dark"]{
  --bg-0:#05050a;            /* app void / letterbox surround */
  --bg-1:#08080f;            /* canvas */
  --bg-2:#0d0d18;            /* panels / sidebar */
  --bg-3:#121222;            /* cards / raised */
  --bg-4:#191930;            /* hover / selected row */
  --bg-5:#22223e;            /* pressed / popover */
  --line-1:rgba(255,255,255,.06);
  --line-2:rgba(255,255,255,.10);
  --line-3:rgba(255,255,255,.16);
  --text-1:#f4f2ff;          /* 18.0:1 on bg-1 */
  --text-2:#c9c6e3;
  --text-3:#a5a3c0;          /* 8.2:1 on bg-1 — metadata floor */
  --text-4:#7d7a99;          /* large/decorative only, never body */
  --lime:#d4ff3a;            /* 17.3:1 on bg-1; ink on lime = #10140a */
  --lime-dim:#a8cc2e;
  --violet:#7c3aed;          /* solid fills, white text 5.7:1 */
  --violet-bright:#a78bfa;
  --violet-soft:#c4b5fd;     /* 10.8:1 on bg-1 — links/active text */
  --focus:#d4ff3a;
  --success:#34d399; --warning:#fbbf24; --danger:#fb7185; --info:#38bdf8;
  --record:#ff3b30;          /* record/playhead-adjacent only */
  --playhead:#d4ff3a;        /* Dex lime = where you are in time */
}
```
Playhead decision: Resolve uses red; 10xeditor uses **lime** (brand + “now”), reserving red strictly for record/destructive. One playhead colour everywhere: timeline, transcript, waveform, scopes.

### Light (secondary; docs, packs gallery, daytime photo culling)
```css
[data-theme="light"]{
  --bg-0:#eceaf6; --bg-1:#f7f5ff; --bg-2:#ffffff; --bg-3:#ffffff;
  --bg-4:#efedfb; --bg-5:#e4e0f7;
  --line-1:rgba(20,16,48,.08); --line-2:rgba(20,16,48,.13); --line-3:rgba(20,16,48,.22);
  --text-1:#141126; --text-2:#33304d; --text-3:#4b4866; /* 8.1:1 on bg-1 */
  --text-4:#6d6a88;
  --lime:#d4ff3a;            /* fills only, always with dark ink */
  --lime-ink:#3f6212;        /* lime-family text on light, 6.6:1 */
  --violet:#6d28d9;          /* white text 7.1:1 */
  --violet-bright:#7c3aed; --violet-soft:#5b21b6;
  --focus:#6d28d9;
  --success:#047857; --warning:#b45309; --danger:#be123c; --info:#0369a1;
  --record:#dc2626; --playhead:#65a30d;
}
```
Rule: lime is a **fill/glow** colour, never small text on light; violet is the light-theme text/action colour. Dark theme inverts: lime is text-safe, violet needs its bright/soft steps for text.

### Studio accents (identity, used at ≤10% of any screen)
| Studio | Accent | Gradient partner | Dex pose |
|---|---|---|---|
| Video | Violet `#8b5cf6` | Fuchsia `#e84393` | Director / clapperboard |
| Photo | Cyan `#22d3ee` (11.1:1 on dark) | Sky `#38bdf8` | Camera |
| Colour | Spectrum (conic) + amber `#fbbf24` | Full wheel | Colour wheels |
| Music | Pink `#f472b6` (7.5:1 on dark) | Violet `#a78bfa` | DJ |

Studio accent appears in: switcher pill, active tab underline/icon, Dex pose badge, empty-state bloom, pack cards. It never recolours the timeline clips’ semantic colours (video slate-violet, audio green, captions amber, titles pink — fixed across studios so users learn one language).

### Timeline clip colours (semantic, fixed)
Video `#3b3f6b` fill / `#8b93ff` edge · Audio `#14532d`/`#34d399` waveform · Captions `#713f12`/`#fbbf24` · Titles/graphics `#701a45`/`#f472b6` · Adjustment/grade `#4c1d95`/`#c4b5fd` · Disabled: desaturate 70% + hatch. Selected clip: lime 2px outline + lift shadow. Agent-proposed (diff) clips: dashed lime outline + “Dex” chip until approved.

---

## 3. Gradient recipes (CSS, copy-paste)

All chromatic gradients interpolate `in oklch` for vivid midpoints. Atmosphere blooms stay ≤14% opacity over `--bg-1`.

```css
/* Dex signature — logo, primary CTA hover, export success */
--grad-dex: linear-gradient(in oklch 115deg, #d4ff3a 0%, #7ee787 34%, #22d3ee 62%, #8b5cf6 100%);
/* Aurora atmosphere — onboarding, empty states, packs hero (behind glass) */
--grad-aurora:
  radial-gradient(60% 50% at 18% 8%,  rgba(212,255,58,.14), transparent 60%),
  radial-gradient(55% 55% at 85% 12%, rgba(139,92,246,.20), transparent 62%),
  radial-gradient(70% 60% at 55% 110%,rgba(34,211,238,.10), transparent 60%),
  linear-gradient(#0a0a16,#08080f);
/* Studio identities */
--grad-video:  linear-gradient(in oklch 120deg,#7c3aed,#e84393);
--grad-photo:  linear-gradient(in oklch 120deg,#0ea5e9,#22d3ee 55%,#34d399);
--grad-music:  linear-gradient(in oklch 120deg,#ec4899,#8b5cf6);
--grad-colour: conic-gradient(from 210deg,#f43f5e,#f59e0b,#d4ff3a,#34d399,#22d3ee,#8b5cf6,#ec4899,#f43f5e);
/* Glass panel sheen (control layer only) */
--grad-glass: linear-gradient(180deg,rgba(255,255,255,.07),rgba(255,255,255,.02) 42%,rgba(255,255,255,0));
/* Metallic floor — marketing hero pedestal (Linear lesson) */
--grad-floor: linear-gradient(180deg,rgba(255,255,255,.14),rgba(255,255,255,.02) 55%,transparent);
/* Text gradient — display headlines only, ≥32px, never UI labels */
.grad-text{background:var(--grad-dex);-webkit-background-clip:text;background-clip:text;color:transparent}
```
Bans: gradients behind preview/timeline/scopes; animated gradient hue-rotation in editor chrome (GPU + colour judgement); gradient text below 32px; rainbow borders except Colour studio identity and Dex moments.

---

## 4. Typography

### Stack decision
| Role | Face | Why | Licence |
|---|---|---|---|
| Display + UI | **Geist Variable** (100–900) | Sharper/developer feel than Inter, tabular figures, pairs with Geist Mono; Linear-grade precision with more character | SIL OFL 1.1 |
| Fallback UI | Inter Variable | Safest default, cv01/ss03, huge language coverage | SIL OFL 1.1 |
| Mono / timecode | **Geist Mono Variable** | Timecode, scopes readouts, shortcuts, pack metadata | SIL OFL 1.1 |
| Editorial accent | Instrument Serif (400 + italic) | Marketing/packs/empty-state warmth (Arc lesson); never editor chrome | SIL OFL 1.1 |
| Captions (in-video) | User/pack choice; default Geist 700 | Caption packs ship their own OFL faces | per pack |

Avoid for redistribution: SF Pro (proprietary, no web embedding), Berkeley Mono (commercial, restricts editors/OSS), Satoshi (ITF licence forbids subsetting/redistribution — fatal for an open-source repo). All chosen faces: self-host woff2, subset latin + latin-ext first, `font-display:swap`, preload UI face only. Budget: ≤120 KB total font payload initial; mono + serif lazy.

```css
--font-ui:"Geist","Inter",system-ui,-apple-system,"Segoe UI",sans-serif;
--font-mono:"Geist Mono","JetBrains Mono",ui-monospace,"SF Mono",monospace;
--font-serif:"Instrument Serif",Georgia,serif;
font-feature-settings:"ss01","cv01","tnum" 0; /* tnum on for timecode/data only */
```

### Type scale (editor-dense register + display register)
| Token | Size/line | Weight | Tracking | Use |
|---|---|---|---|---|
| display-xl | clamp(44px,6vw,84px)/0.98 | 560 | −0.03em | Marketing hero |
| display | 40/1.02 | 560 | −0.025em | Onboarding, empty states |
| title-lg | 24/1.15 | 600 | −0.02em | Dialogs, pack titles |
| title | 17/1.25 | 600 | −0.01em | Panel headers |
| body | 14/1.5 | 450 | 0 | Chat, docs, settings |
| ui | 13/1.35 | 500 | 0 | Buttons, menus, lists |
| ui-sm | 12/1.3 | 500 | +0.01em | Timeline labels, inspector |
| micro | 11/1.25 | 600 | +0.06em uppercase | Eyebrows, track headers |
| mono | 12/1.4 | 450 | 0, tnum | Timecode `00:01:23:12`, readouts |
| mono-sm | 11/1.3 | 500 | +0.04em | Shortcut chips, metadata |

Weights: 450 body / 500 UI / 560–600 emphasis / 700 captions+display accent. Never below 400 in chrome. Two-tone headline device (white lead clause + `--text-3` remainder, same size) for marketing and onboarding.

---

## 5. Space, radius, shadow, glass

- **Spacing:** 4px base — 4/8/12/16/20/24/32/40/56/80. Panel padding 12–16; timeline track heights 28/40/56 (compact/standard/large); toolbar 40; top bar 48.
- **Radius:** 6 controls · 10 cards/inputs · 14 panels/popovers · 20 dialogs/sheets · 999 pills/chips. Dex surfaces may use 24 (rounder = mascot). Timeline clips 6 (dense, professional).
- **Borders:** 1px hairlines `--line-1/2`; selected/focus states use outline, not thicker borders (no layout shift).
- **Shadows (dark = inset light first, drop second):**
```css
--shadow-card: inset 0 1px 0 rgba(255,255,255,.06), 0 1px 2px rgba(0,0,0,.4);
--shadow-pop:  inset 0 1px 0 rgba(255,255,255,.08), 0 12px 32px rgba(0,0,0,.5), 0 2px 8px rgba(0,0,0,.4);
--shadow-key:  inset 0 1px 0 rgba(255,255,255,.18), inset 0 -2px 0 rgba(0,0,0,.45), 0 2px 6px rgba(0,0,0,.45);
--glow-lime:   0 0 0 1px rgba(212,255,58,.35), 0 0 24px rgba(212,255,58,.18);
--glow-violet: 0 0 0 1px rgba(167,139,250,.35),0 0 28px rgba(124,58,237,.28);
```
- **Glass:** control layer only (top bar, ⌘K palette, agent panel header, floating transport). `background:rgba(13,13,24,.72); backdrop-filter:blur(18px) saturate(1.4)` + `--grad-glass` sheen + hairline. Max 2 blurred layers on screen; never over preview/timeline canvas; `@media (prefers-reduced-transparency)` → opaque `--bg-3`. Blur is a GPU budget item, not a default.

## 6. Icons
Lucide (ISC, 24px grid, 2px stroke, round caps/joins, `currentColor`), tree-shaken per-icon. Sizes: 14 inline · 16 UI · 18 toolbar · 20 studio switcher; stroke 1.75 at ≥18px, 2 at ≤16px. Active studio icon may fill with studio gradient via SVG gradient def (one per studio). Custom pictograms (Teenage Engineering lesson) only for: Dex poses, studio marks, grade node types, waveform/scope glyphs — drawn on Lucide grid so they sit as family. No emoji as UI icons. Every icon-only control: `aria-label` + tooltip with shortcut.

## 7. Motion
Springs for space, fades for state (M3 Expressive), Dex gets personality, data gets none.
```css
--ease-out:cubic-bezier(.22,1,.36,1);        /* entrances */
--ease-inout:cubic-bezier(.65,0,.35,1);      /* moves */
--ease-spring:cubic-bezier(.34,1.56,.64,1);  /* Dex, chips, success — overshoot */
--dur-1:90ms;   /* hover/press feedback */
--dur-2:160ms;  /* menus, tooltips, toggles */
--dur-3:240ms;  /* panels, palette, studio switch */
--dur-4:380ms;  /* onboarding, Dex celebrations */
```
- Press: scale .97, 90ms. Hover: bg step + border step, no movement in dense lists.
- ⌘K palette: fade + translateY(6px→0) + scale(.99→1), 160ms ease-out; results stagger 12ms, max 6.
- Studio switch: accent bloom crossfade 240ms + Dex pose swap with spring; layout does not slide (pro tool stability).
- Agent diff: proposed clips pulse dashed lime twice, then rest; approve = confetti burst (Dex, ≤600ms, canvas, once) + clips settle with spring.
- Timeline/preview: **zero decorative motion**; playhead is 1:1 with time; scrubbing never eases.
- Dex idle: bob 2.4s ease-in-out infinite alternate ±3px, blink, occasional wave; thinking = colour-wheel spin; render progress = playhead sweep. All transform/opacity only.
- `prefers-reduced-motion`: kill bob/confetti/stagger/parallax; keep ≤120ms opacity fades; Dex becomes static pose. Auto-moving content >5s gets pause control (WCAG 2.2.2).

## 8. Timeline / preview patterns
- **Layout:** left rail (studios + packs) · centre preview on neutral `--bg-0` with safe-area/caption guides toggle · right inspector/agent tabs · bottom timeline; transcript as toggleable centre-left pane synced to playhead (Descript) without hiding timeline (CapCut).
- **Preview surround:** matte neutral, no bloom/glass/gradient; optional “grading room” mode dims all chrome to `--text-3` and hides Dex.
- **Timeline:** canvas-rendered clips (never DOM clips), virtualised tracks, waveform peaks precomputed, thumbnails as filmstrip, snap lines lime, markers violet, keyframes diamonds amber, zoom slider + `⌘±`, minimap for long projects. Track headers: micro uppercase + pictogram + mute/solo/lock.
- **Transport:** floating glass pill centred under preview: play (lime), timecode mono, loop, safe areas, fullscreen. Space/K play, J/L shuttle, I/O range — printed in tooltips.
- **Diff review:** agent changes listed as ops with before/after thumbnails; approve per-op or all; undo always visible. This is the trust surface — give it the best typography in the app.
- **Scopes:** waveform/parade/vectorscope/histogram dockable right or floating; neutral panel, lime trace default, skin-tone line marked.
- **Empty states:** Dex pose per studio + one sentence + one primary action + one keyboard hint. No stock illustration, no gradient soup.

## 9. Accessibility (WCAG 2.2 AA floor, AAA where free)
- Contrast: normal text ≥4.5:1, large ≥3:1, UI/focus ≥3:1. Verified pairs above: text-1 18.0:1, text-3 8.2:1, lime-on-dark 17.3:1, white-on-violet 5.7:1 (dark) / 7.1:1 (light), studio accents 7.5–11.1:1 on dark. `--text-4` banned for body text.
- Focus: 2px `--focus` outline + 2px offset, never removed, not obscured by sticky bars (`scroll-padding`).
- Targets: ≥24×24 CSS px AA floor; design primary/icon controls at 36–44px; timeline trim handles get 8px visual + 24px hit area.
- Never colour alone: clip types also labelled; errors get icon + text; selected state = outline + weight, not just tint.
- Keyboard: full editing without pointer (palette, shuttle, nudge `[`/`]`, trim, approve diff); visible shortcut chips; no drag-only operation (WCAG 2.5.7 — every drag has click/keyboard alternative).
- Text resize 200% without loss; reflow at 320px for docs/packs (editor itself is desktop-first but must not clip at 200% zoom).
- Colour-vision: test deuteranopia/protanopia/tritanopia on clip colours + studio accents; lime/violet axis survives most deficiencies, pink/cyan music/photo pair also differs by icon+label.

## 10. Performance budgets (fancy but fast)
Targets are budgets to enforce in CI, not measurements yet.
- Cold start to interactive studio: **<2s** local; LCP ≤2.5s, INP ≤200ms, CLS ≤0.1 at p75 (Core Web Vitals “good”), with internal stretch INP ≤100ms for palette/timeline interactions.
- JS: ≤250 KB gzip initial (current build 80 KB gzip — headroom is for features, not frameworks); CSS ≤30 KB gzip; fonts ≤120 KB initial; Dex raster poses lazy + WebP/AVIF, animated Dex as CSS/SVG not video in chrome.
- Timeline/preview: 60fps scrub on proxies, <50ms scrub response, canvas/WebGPU compositor, OffscreenCanvas workers, no DOM clips, virtualised asset grids, waveform/thumbnail caches content-addressed.
- Effects budget: ≤2 backdrop-blur layers; gradients are static backgrounds (no animated blur/hue in editor); shadows from token set only; `will-change` only during active animation.
- Motion: transform/opacity only; no layout-thrashing animations; long tasks >50ms in interaction handlers are bugs.
- Offline/local: zero CDN fonts/icons/analytics in studio; everything self-hosted so `npx 10xeditor` works on a plane.

## 11. Implementation checklist
1. `packages/ui` tokens file (OKLCH + hex fallback) generated to CSS vars + TS types; components consume semantic tokens only — lint bans raw hex outside token file.
2. Self-host Geist/Geist Mono variable woff2 (+ Inter fallback), subset, preload UI face; Instrument Serif lazy for marketing/packs.
3. Lucide tree-shaken; custom Dex/studio pictograms on 24px grid.
4. Theme: dark default, light + system + grading-room; `prefers-reduced-motion/transparency/contrast` honoured.
5. Contrast test in CI for every token pair used for text/UI; screenshot tests for Dex surfaces + timeline + diff review.
6. Perf CI: bundle budgets, Lighthouse/CWV on hosted demo, timeline 500-clip fixture frame-time test.

## Sources
- Linear design analysis: https://github.com/uthumany/open-oh-my-design/blob/HEAD/design-md/linear.app/DESIGN.md · https://tastekit.dev/gallery/apps/linear
- Raycast design analysis: https://github.com/zrqexcellent/awesome-design-md-skill/blob/HEAD/design-md/raycast/DESIGN.md · https://designway.md/styles/raycast
- Arc design language: https://designbycurio.com/learn/arc-browser-purple-2024 · https://designbycurio.com/learn/arc-browser-prismatic-2023
- Figma/Weave UI observations: https://screenrove.com/weavy/design
- DaVinci Resolve colour page/layout: https://designbycurio.com/learn/davinci-resolve-2004 · https://pacinghouse.com/guides/color-grading-davinci-resolve/
- Descript vs CapCut editing models: https://askcappy.com/blog/descript-vs-capcut/ · https://rooster.cam/compare/descript-vs-capcut
- Teenage Engineering restraint/pictograms: https://github.com/scroobius-pip/fudge-design-md/blob/HEAD/design-md/teenage.engineering.md · https://kage.design/designs/teenage-engineering-landing-page
- Apple HIG summary (semantic colour, materials, contrast, targets): https://github.com/dragoshont/tessera/blob/HEAD/knowledge/apple.md
- Material 3 Expressive (springs, roles, emphasized type): https://saglitz.com/design/material-3 · https://design.ainurhq.com/journal/material-3-expressive · https://designbycurio.com/learn/google-material-3
- Radix Colors 12-step roles/APCA/P3: https://colorfyi.com/blog/radix-ui-colors-guide/ · https://claude-design-skills.convoke.software/styles/radix-themes
- OKLCH colour/gradients: https://colorarchive.org/guides/oklch-color-space-guide/ · https://hueblender.com/blog/oklch-color-css · https://flatlander.studio/2026/11/18/blog-oklch-color-picker-guide/
- Fonts/licences (Inter, Geist, Instrument, traps): https://fontier.ai/free-fonts-for-commercial-use · https://design.jupe.one/guides/typography-engineering/ui-typeface-matrix-opentype/ · https://void.parthkapoor.me/docs/inspire/font-alternatives
- Lucide icons/licence/grid: https://cloudparts.dev/technologies/lucide/ · https://iconoop.com/lucide-icons.html
- WCAG 2.2 AA numbers: https://byaao.com/news/wcag-checklist-for-designers · https://uiuxpass.com/guides/wcag-22-checklist-designers.html
- Core Web Vitals budgets: https://webstandardsconsortium.com/standards/core-web-vitals-budgets/ · https://design.jupe.one/guides/core-web-vitals/

Caveat: several product references are independent design analyses/extractions, not official brand guidelines; values are used as inspiration and re-derived into original 10xeditor tokens above. Font/icon licences should be re-verified from upstream licence files at implementation time.
