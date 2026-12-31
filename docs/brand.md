# Brand — Dex, the 10xeditor mascot

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-wave.svg" width="48" height="43" style="max-width:100%;height:auto" alt="Dex waving hello" /></p>

> **Purpose:** Dex, the mascot: poses, palette, gradients, typography, voice, do/don't and artwork provenance.
>
> [← Docs index](README.md) · [Project README](../README.md)


![Dex, the 10xeditor mascot](../assets/dex-icon.webp)

**Dex** is the face of 10xeditor: a lime-and-violet aperture/play-button
creature who wears headphones, a film-strip scarf and a colour-wheel cheek
sticker, and trails a glowing playhead tail. Dex is the friendly guide who
greets you, directs the edit, and celebrates the export — the human-feeling
counterpart to "your agent does the edit, you approve every diff."

![Dex character sheet — wave, director, colour, photo, music, celebrate](../assets/dex-character-sheet.webp)


## Logo — 10x

The mark is minimal: a single rounded **play triangle** whose point extends
into an **x** — play, and the multiplier — lime `#d4ff3a` → violet `#7c3aed`
on a dark squircle (`#08080f`).

- `assets/logo.svg` — primary mark on dark squircle (app icon / favicon)
- `assets/logo-mark.svg` — transparent mark for dark surfaces
- `assets/logo-lockup.svg` — mark + `10xeditor` wordmark (Geist stack)
- `assets/favicon.svg`, `assets/logo-{32,180,192,512,1024}.png` — exports
- Studio: `/logo.svg` in the TopBar, favicon, apple-touch and PWA icons
- Desktop: Tauri icons generated from the same mark
- Clear space: 25% of mark width; minimum size 24px; don't recolour,
  stretch, rotate, add shadows, or place the transparent mark on light
  backgrounds without the squircle.

Provenance: concept icon generated 2026-12-31 at the maintainer's request
(AI-generated raster, `assets/logo-1024.png` lineage); `logo.svg` /
`logo-mark.svg` / `logo-lockup.svg` are clean geometric recreations authored
for this repo. Maintainer to confirm generator terms, as with Dex.

## Colours

| Token | Value | Use |
|---|---|---|
| Dex lime | `#d4ff3a` | Primary accent, playhead tail, success highlights, focus glow |
| Dex violet | `#7c3aed` (approx.) | Secondary accent, aperture body, gradients with lime |
| Studio dark | `#0b0b12` / `#08080f` | Background Dex always sits on — never put Dex on white |
| Supporting | pink `#ec4899`, cyan `#22d3ee`, amber `#f59e0b` | Confetti, colour-wheel, studio accents (sparingly) |

Lime on dark is the signature pairing. Keep text off Dex's body; Dex carries
emotion, UI copy carries information.

## Poses

Source of truth: `assets/dex-character-sheet.webp` (1408×1760, 3×2 grid) and
`assets/dex-icon.webp` (1600×1600 app icon). Poses live beside them as **transparent alpha cutouts**
`assets/dex-<pose>.webp` (+ `.png`), animated wrappers
`assets/dex-animated-<pose>.svg` for GitHub/docs, and are mirrored
web-optimised, in `apps/studio/public/dex/<pose>.webp`.

| Pose | File | Use it for |
|---|---|---|
| `wave` | `dex-wave.webp` | Onboarding, empty states, first-run greeting, Agent chat empty state |
| `director` | `dex-director.webp` | **Video studio**, preview empty/loading, planning/thinking states |
| `colour` | `dex-colour.webp` | **Colour studio**, grade packs, colour-wheel moments |
| `photo` | `dex-photo.webp` | **Photo studio**, cull/batch moments |
| `music` | `dex-music.webp` | **Music studio**, score/remix moments, floating ♪ notes |
| `celebrate` | `dex-celebrate.webp` | Export success, pack applied, milestones, packs gallery header |
| `icon` | `dex-icon.webp` | Logo, favicon, avatars, small badges, demo-mode/error pill |

## In the studio UI

Use the reusable component — never hand-roll an `<img>` for Dex:

```tsx
import Dex from './components/Dex'

<Dex pose="wave" size={84} state="empty" label="Dex waving hello" />
<Dex pose="director" size={30} state="loading" />
<Dex pose="celebrate" size={36} state="success" />
```

Props: `pose` (`wave|director|colour|photo|music|celebrate|icon`), `size`
(px), `state` (`idle|loading|success|error|empty` — picks a sensible pose
if none is given), `animated` (default `true`), `label` (accessible name;
omit for decorative use).

Motion is CSS transform/opacity only (`.dex-*` in `apps/studio/src/styles.css`):
gentle bobbing, a waving tilt for `wave`, a spinning conic colour-wheel
badge for `colour`, floating ♪ notes for `music`, floating film frames for
`director`/`photo`, a confetti burst for `celebrate`/`success`, and a
playhead sweep + bounce for `loading`. There is no blink overlay — that
isn't possible on raster art; the bob/tilt carries the life instead.
**All motion stops under `prefers-reduced-motion: reduce`**, in both the
component and the stylesheet.

## Do / don't

- ✅ Dex on dark backgrounds, with clear space around the scarf/tail.
- ✅ One Dex per surface region (logo *or* header *or* empty state) — Dex is
  a guide, not wallpaper.
- ✅ Match the pose to the studio/state (table above); celebrate only real
  wins (export done, pack applied), never fake progress.
- ✅ Alt text that names Dex and the action: "Dex holding a clapperboard,
  directing the edit" — or decorative (`label` omitted) when adjacent text
  already says it.
- ❌ Don't recolour, stretch, rotate statically, crop the headphones/scarf,
  or put Dex on white/light backgrounds.
- ❌ Don't use Dex to imply a feature exists (no "Dex rendered your video"
  before the hero workflow ships) — brand never outruns the product.
- ❌ Don't add new poses by AI-generating lookalikes ad hoc; extend the
  character sheet deliberately so Dex stays one character.

## Moving Dex: now and later

- **Now:** raster WebP poses + CSS animation (above). Cheap, fast, no deps,
  works offline — the right trade for a local-first studio.
- **Now also:** a hand-built SVG Dex (crisp at any size, true blink/wave
  rigging) — see the showcase below. **Later, if warranted:** Lottie
  animations for onboarding/export moments, and
  short looping video/WebM Dex for launch pages and the demo GIF end card.
  Any of these must keep the reduced-motion and performance rules: no
  layout-thrashing animation, lazy-load below the fold, and a static pose
  as the fallback.

## Licence / provenance

Dex and the artwork in `assets/dex-*.webp` are project assets of
10xeditor, distributed under the project's Apache-2.0 licence like the rest
of the repository (see `LICENSE`). Forks may keep Dex with attribution;
please don't use Dex to imply endorsement of a different product.

**Provenance record (current artwork).** Creator: the 10xeditor project
(maintainer-commissioned for this repository, 2026-12-31). Tool/source:
AI image generation (`image_gen`) — two generated originals, the
character sheet (`assets/dex-character-sheet.webp`, 1408×1760) and the
app icon (`assets/dex-icon.webp`, 1600×1600); the six square poses
(`dex-wave/director/colour/photo/music/celebrate.webp`, 512×512) are
crops of that sheet, mirrored web-optimised in `apps/studio/public/dex/`.
Upstream licence: none — no third-party stock, fonts, logos or other
upstream artwork is incorporated, so there is no upstream licence to
preserve; the project distributes the artwork under Apache-2.0 as above.
If you contribute new Dex art, extend this record in the same PR
(creator, tool/source, upstream licence) — same rule as every other
asset in the repo (see [licensing.md](licensing.md)).


## Showcase — banner, social card, animated Dex

<p align="center">
  <img src="../assets/dex-hero.svg" alt="10xeditor hero banner: Dex waves beside the 10xeditor wordmark on a dark canvas" width="720" height="203" style="max-width:100%;height:auto" />
</p>

| Asset | Size | Use |
|---|---|---|
| [`assets/dex-hero.svg`](../assets/dex-hero.svg) | 1280×360 | README / docs hero banner |
| [`assets/dex-social.svg`](../assets/dex-social.svg) | 1280×640 | Social preview card (see upload note below) |
| [`assets/dex-animated.svg`](../assets/dex-animated.svg) | 512×512 | Animated Dex: CSS-in-SVG bob, blink, wave and colour-wheel spin, with a SMIL fallback pulse; all motion stops under `prefers-reduced-motion: reduce` |
| `assets/dex-<pose>.webp` | 512×512 each | The six raster poses (table above) |
| `assets/dex-icon.webp` | 1600×1600 | App icon / avatar |
| `assets/dex-character-sheet.webp` | 1408×1760 | Character sheet, source of the pose crops |

<p align="center">
  <img src="../assets/dex-social.svg" alt="10xeditor social card: Dex beside the wordmark and tagline on a dark canvas" width="640" height="320" style="max-width:100%;height:auto" />
  <img src="../assets/dex-animated.svg" alt="Animated Dex bobbing, blinking and waving" width="220" height="220" style="max-width:100%;height:auto" />
</p>

The SVG assets are self-contained (no external fonts or images; Geist is
named first in the font stack with system fallbacks) and carry their own
`#08080f` canvas, so they are legible on both GitHub light and dark themes.
Never place them — or any Dex — on white; the dark canvas is part of the
artwork, not a background you may swap.

> **Social preview upload (maintainer: Manish).** GitHub does not pick up a
> social preview image from the repo automatically, and it does not accept
> SVG there. Export `assets/dex-social.svg` to a 1280×640 PNG (any SVG
> renderer; keep the `#08080f` canvas), then upload it once under
> **repo → Settings → General → Social preview**. Until that upload happens,
> shared links will show GitHub's default card, not Dex. Re-upload whenever
> the wordmark/tagline changes.

## Palette — hex and OKLCH

OKLCH values are computed from the hex (sRGB) values; hex is the source of
truth in code (`apps/studio/src/styles.css`), OKLCH is for design tools and
perceptually-even ramps. Swatch glyphs are approximate — trust the numbers.

| Swatch | Token | Hex | OKLCH | Use |
|:---:|---|---|---|---|
| 🟩 | Dex lime | `#d4ff3a` | `oklch(93.8% 0.211 121.8)` | Primary accent, playhead, focus glow, success highlights |
| 🟪 | Dex violet | `#7c3aed` | `oklch(54.1% 0.247 293.0)` | Secondary accent, aperture body, headphone cups |
| 🟪 | Studio violet | `#8b5cf6` | `oklch(60.6% 0.219 292.7)` | UI violet, gradient end, glass tint |
| ⬛ | Canvas | `#08080f` | `oklch(13.8% 0.016 284.2)` | The background Dex always sits on |
| ⬛ | Studio dark | `#0b0b12` | `oklch(15.3% 0.015 284.5)` | Raised dark surfaces |
| ⬛ | Matte | `#101016` | `oklch(17.6% 0.012 285.1)` | Grading surround — never glass, never tinted |
| ⬛ | Opaque glass fallback | `#17172a` | `oklch(21.5% 0.037 282.8)` | Reduced-transparency default surface |
| 🩵 | Cyan | `#22d3ee` | `oklch(79.7% 0.134 211.5)` | Gradient mid-stop, photo/colour accents (sparingly) |
| 🩷 | Pink | `#ec4899` | `oklch(65.6% 0.212 354.3)` | Confetti, colour-wheel, music accents (sparingly) |
| 🟧 | Amber | `#f59e0b` | `oklch(76.9% 0.165 70.1)` | Confetti, warnings-adjacent accents (sparingly) |
| ⬜ | Text | `#f4f2ff` | `oklch(96.6% 0.017 293.1)` | Primary text on dark |
| 🪻 | Vibrant label | `#c9c6e4` | `oklch(83.8% 0.042 290.1)` | Secondary text on glass (AA over blur) |

## Gradients

| Gradient | CSS | Use |
|---|---|---|
| Signature | `linear-gradient(115deg, #d4ff3a, #22d3ee 55%, #8b5cf6)` | Display headlines / wordmark `10x` only — never UI labels |
| Dex body | `linear-gradient(135deg, #d4ff3a, #7ee787 55%, #7c3aed)` | SVG Dex aperture body |
| Studio aurora | `linear-gradient(120deg, #8b5cf6, #ec4899 55%, #f59e0b)` | Chrome accents, pack art (≤10% of a screen) |
| Play / approve | `linear-gradient(120deg, #d4ff3a, #34d399)` | Primary transport and approve actions, dark text on top |
| Glass sheen | `linear-gradient(135deg, rgba(255,255,255,.16), rgba(255,255,255,.03) 38%, transparent 62%)` | Specular highlight on glass, top-left light source |

One light source, top rim brightest. Gradients are identity punctuation:
footage brightest, Dex second, chrome third (see
[design-system.md](design-system.md)).

## Typography — Geist

- **Geist** for UI and display; **Geist Mono** for timecode, numbers and
  eyebrow labels (always `font-variant-numeric: tabular-nums` for mono /
  timecode roles). Inter/system is the fallback stack.
- Wordmark: `10xeditor`, lowercase, tight tracking; `10x` may carry the
  signature gradient, `editor` stays text-coloured. Never letterspace the
  wordmark, never set it in a serif or a rounded font.
- Display headlines may use gradient text; UI labels never do.
- Fonts are OFL and self-hosted when bundled — no proprietary system font is
  embedded, and no font is fetched from a third-party CDN at runtime
  (local-first means the studio works offline). The SVG brand assets name
  Geist first and fall back gracefully where it is not installed.

## Voice

Dex carries emotion; copy carries information. The voice is a skilled
friend in the edit bay: direct, warm, honest about status.

- ✅ "Your agent does the edit. You approve every diff."
- ✅ "No API key required." / "In local mode your footage never leaves your
  machine." — precise, checkable claims.
- ✅ Say what shipped and what is planned, in the same breath
  ("detected today, invocation planned").
- ❌ Hype without a reproducible feature ("revolutionary", "magic",
  "10× your workflow overnight").
- ❌ Privacy absolutes that hide the external-brain caveat.
- ❌ Competitor name-dropping in comparisons — describe categories, let the
  work speak.
- ❌ Making Dex claim work Dex didn't do ("Dex rendered your video" before
  the hero workflow ships).

## Do / don't — quick card

| Do | Don't |
|---|---|
| Dex on `#08080f` (or studio dark), clear space around scarf/tail | Dex on white/light, or cropped headphones/scarf |
| One Dex per surface region, pose matched to studio/state | Dex as wallpaper, or celebrate poses for fake progress |
| Lime for playhead/primary action; violet for identity | Lime body text on dark; red for anything but record/danger |
| Alt text naming Dex and the action | `alt="mascot"` or empty alt on meaningful Dex |
| Extend the character sheet deliberately for new poses | Ad-hoc AI-generated lookalikes |
| Reduced-motion and reduced-transparency fallbacks, always | Layout-thrashing or backdrop-filter animation |

## Provenance — SVG assets

The SVG assets (`dex-hero.svg`, `dex-social.svg`, `dex-animated.svg`) are
hand-authored vector artwork for this repository (2026-12-31), drawn from
the same geometry as the studio's inline SVG fallback
(`apps/studio/src/components/DexSvg.tsx`), which itself follows the raster
character sheet. No third-party stock, fonts, logos or upstream artwork is
incorporated; there is no upstream licence to preserve. They are distributed
under the project's Apache-2.0 licence like the rest of the repository —
preserve copyright/licence notices and any `NOTICE` contents on
redistribution, and please don't use Dex to imply endorsement of a different
product. New brand art extends this record in the same PR (creator,
tool/source, upstream licence), per [licensing.md](licensing.md).

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.

## Design tooling provenance

UI polish follows the **impeccable** skill (pbakaus/impeccable, Apache-2.0),
vendored as markdown only under `.claude/skills/impeccable/` (SKILL.md +
reference/; its scripts/launcher are intentionally not vendored — fetch them
from upstream if needed). Brief wins: Liquid Glass, Dex and the dark canvas
are pinned identity, refined rather than redesigned away.
