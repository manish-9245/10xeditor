# @10xeditor/director

The Director loop: **plan → ops → diff → approve → QC**. No API key required.

```ts
import { Director } from "./src/index.ts"; // @10xeditor/director once wired
import { createProject } from "../core-ir/src/index.ts";

const project = createProject("Talking head"); // or load an existing Project
const director = new Director(); // builtin rule-based brain
const plan = await director.plan(
  "Clean up this talking head, add captions, teal grade, 9:16 variant, lofi score",
  project,
);
console.log(plan.diff);            // dry-run diff; project untouched
const { project: edited, qc } = director.approve(plan, project, { acknowledgeFlagged: true });
// or: director.reject(plan);     // state machine locks either way
```

- **Brain interface** — `{ name, kind: "coding-tool" | "api" | "local" | "builtin", plan(prompt, projectSummary) }`.
  Any brain's steps are dry-run through core-ir `applyOps` before approval;
  invalid plans are reported with the failing step/op, never applied.
- **Builtin brain** — deterministic rules over prompt keywords + project
  state. Real ops for silence/filler cuts (from word timings, all tracks
  re-timed), word-timed captions, punch-ins, colour grades, reframe focal
  keyframes on picture clips, and a generated MIDI music score. Steps it cannot honestly
  do (transcription, loudness rendering) are deferred with the capability
  they need — never fake ops.
- **Provider brains** — `discoverBrains()` reuses `@10xeditor/providers`
  detection. Detected ≠ invoked: coding tools direct via MCP, and local/API
  invocation adapters are not wired yet, so their `plan()` throws
  `BrainNotInvokedError` explaining why instead of fabricating a plan.
- **Recipes** — `director.executeRecipe(pack, project, { approve })` runs
  pack recipes (e.g. `talking-head-cleanup`); unknown actions are reported,
  not dropped.
- **QC** — `runQc(project, { targetLufs, measuredLufs })`: caption safe
  area/readability, loudness target field (honest `unmeasured` state), black
  clips/gaps, overlaps, missing assets/grades, plus core-ir validation.
- **Human craft** — taste presets (`natural` default, `retention`,
  `cinematic`, `podcast`), restraint budgets (cuts/punch-ins per minute,
  pause floor 250ms natural / 120ms retention, filler-density preservation
  in long-form), J/L-cut audio offsets at joins, skin-protection saturation
  caps, caption CPS target 17 / hard gate 20, loudness -14 social / -16
  podcast with -1 dBTP ceiling. Low-confidence/taste steps (grade, music,
  reframe, over-budget cleanup) are diff-flagged in `plan.diff.flaggedSteps`
  and `approve()` requires `acknowledgeFlagged: true` — never silent.
  Options shape (`CraftOptions` in `src/craft.ts`) is import-ready for
  wiring from `@10xeditor/craft`.
- **Eval** — `runEval()` scores QC against seeded-defect fixtures; the clean
  fixture must stay error-free.

Tests: `node --test test/*.test.ts`
