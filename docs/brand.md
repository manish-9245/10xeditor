# Brand — Dex, the 10xeditor mascot

![Dex, the 10xeditor mascot](../assets/dex-icon.webp)

**Dex** is the face of 10xeditor: a lime-and-violet aperture/play-button
creature who wears headphones, a film-strip scarf and a colour-wheel cheek
sticker, and trails a glowing playhead tail. Dex is the friendly guide who
greets you, directs the edit, and celebrates the export — the human-feeling
counterpart to "your agent does the edit, you approve every diff."

![Dex character sheet — wave, director, colour, photo, music, celebrate](../assets/dex-character-sheet.webp)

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
`assets/dex-icon.webp` (1600×1600 app icon). Individual square crops
(512×512) live beside them as `assets/dex-<pose>.webp` and are mirrored,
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
- **Later, if warranted:** a hand-built SVG Dex (crisp at any size, true
  blink/wave rigging), Lottie animations for onboarding/export moments, and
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
