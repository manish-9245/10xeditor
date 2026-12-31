/** Photo presets as data (Adjustments) + apply with intensity blending. */
import { applyAdjustments, blendImages, type Adjustments, type RgbaImage } from "./image.ts";

export interface PhotoPreset { id: string; name: string; description: string; adjustments: Adjustments }

export const PRESETS: Record<string, PhotoPreset> = {
  "teal-orange": {
    id: "teal-orange", name: "Teal & Orange", description: "Blockbuster split tone: teal shadows, warm highlights.",
    adjustments: {
      contrast: 0.18, saturation: 0.12, temperature: 0.15,
      splitShadow: { color: [16, 78, 92], strength: 0.55 },
      splitHighlight: { color: [255, 178, 102], strength: 0.4 },
      vignette: 0.25,
    },
  },
  mono: {
    id: "mono", name: "Mono", description: "Punchy black & white with a red-filter channel mix.",
    adjustments: {
      channelMix: [[0.45, 0.4, 0.15], [0.45, 0.4, 0.15], [0.45, 0.4, 0.15]],
      contrast: 0.22, saturation: -1, vignette: 0.3, grain: 0.18,
    },
  },
  film: {
    id: "film", name: "Film", description: "Faded colour negative: lifted blacks, soft contrast, grain.",
    adjustments: {
      contrast: -0.12, saturation: -0.18, temperature: 0.12, fade: 0.22, grain: 0.35,
      splitShadow: { color: [38, 52, 48], strength: 0.25 },
      splitHighlight: { color: [255, 226, 178], strength: 0.22 },
    },
  },
  vivid: {
    id: "vivid", name: "Vivid", description: "Travel-post saturation and bite.",
    adjustments: { contrast: 0.2, saturation: 0.55, exposure: 0.08, sharpen: 0.5 },
  },
  portrait: {
    id: "portrait", name: "Portrait", description: "Soft skin-friendly warmth, gentle contrast, slight glow blur.",
    adjustments: {
      contrast: -0.08, saturation: -0.05, temperature: 0.18, tint: 0.06,
      shadows: 0.18, highlights: -0.12, blur: 1, vignette: 0.18,
    },
  },
  fade: {
    id: "fade", name: "Fade", description: "Matte, washed-out editorial look.",
    adjustments: { contrast: -0.28, saturation: -0.3, fade: 0.42, exposure: 0.12 },
  },
  noir: {
    id: "noir", name: "Noir", description: "Hard monochrome, crushed blacks, heavy vignette.",
    adjustments: {
      channelMix: [[0.3, 0.55, 0.15], [0.3, 0.55, 0.15], [0.3, 0.55, 0.15]],
      contrast: 0.45, saturation: -1, exposure: -0.15, vignette: 0.55, grain: 0.25,
    },
  },
  golden: {
    id: "golden", name: "Golden Hour", description: "Warm sunset glow.",
    adjustments: {
      temperature: 0.55, tint: 0.1, saturation: 0.2, exposure: 0.1, contrast: 0.05,
      splitHighlight: { color: [255, 190, 90], strength: 0.35 },
    },
  },
};

export function listPresets(): PhotoPreset[] { return Object.values(PRESETS); }
export function getPreset(id: string): PhotoPreset {
  const p = Object.hasOwn(PRESETS, id) ? PRESETS[id] : undefined;
  if (!p) throw new Error(`Unknown preset "${id}". Available: ${Object.keys(PRESETS).join(", ")}`);
  return p;
}
/** Apply a preset (id or preset object) at intensity 0..1 (default 1). */
export function applyPreset(img: RgbaImage, preset: string | PhotoPreset, intensity = 1): RgbaImage {
  const p = typeof preset === "string" ? getPreset(preset) : preset;
  const graded = applyAdjustments(img, p.adjustments);
  return intensity >= 1 ? graded : blendImages(img, graded, Math.max(0, intensity));
}
