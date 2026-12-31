# @10xeditor/photo

Pure pixel pipeline on RGBA buffers + ffmpeg file adapter. Zero dependencies.

```ts
import { applyPreset, batchApply, processImageFile, flattenPhotoIR } from "@10xeditor/photo";

const graded = applyPreset(image, "teal-orange", 0.8);   // intensity 0..1
const { results, report } = batchApply(items, "film");   // images + before/after report
await processImageFile("in.jpg", "out.jpg", "vivid");    // real files via ffmpeg
const { image } = flattenPhotoIR(photoIR, baseImage, { grades: { g1: "mono" } });
```

`Adjustments`: exposure (stops), contrast, saturation, temperature, tint,
shadows/highlights, fade, channelMix, split-tone shadow/highlight, sharpen,
blur, vignette, grain (seeded). Presets: teal-orange, mono, film, vivid,
portrait, fade, noir, golden — all plain data in `PRESETS`.

Also: `resizeImage` (bilinear/nearest), `cropImage`, `cropToAspect`,
`resizeToFit`, `flipImage`, `rotate90`, `imageStats`, `beforeAfterStats`,
pure `encodePpm`/`decodePpm`/`encodeBmp`/`decodeBmp`, and
`decodeImageFile`/`encodeImageFile`/`probeImageSize` (arg-array ffmpeg spawn).

Test: `node --test test/*.test.ts`
