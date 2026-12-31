# @10xeditor/craft

Human-craft rules as code: taste presets (Natural/Punchy/Cinematic/Retention),
per-format restraint budgets, Murch Rule-of-Six cut scoring, J/L cut planning,
caption/colour/photo/music QC, systematic MIDI humanisation, loudness targets,
confidence routing, and the `evaluateCraft` export QC gate.

Pure functions, zero dependencies, erasable TypeScript (runs under Node type
stripping). Source research: `HUMAN_CRAFT_RESEARCH.md`; summary and Director
enforcement guidance: `docs/human-craft.md`.

```ts
import { evaluateCraft, humaniseNotes, scoreCut, routeDecision } from "@10xeditor/craft";

const report = evaluateCraft(
  { durationMs: 60000, pauses: [{ durationMs: 0 }],
    captions: [{ text: "…", startMs: 0, endMs: 2000 }],
    loudness: { integratedLufs: -8, truePeakDbtp: -0.2 } },
  { preset: "natural", format: "talking-head" },
);
report.pass;       // false — zero-silence + hot loudness are hard blocks
report.hardBlocks; // Violation[] with codes, values, limits, messages
report.metrics;    // cut density, caption CPS max, skin deviation, LUFS, …
```

Tests: `node --test test/*.test.ts` (seeded defects must fail QC).
