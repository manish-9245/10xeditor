# @10xeditor/colour

Colour grading for 10xeditor. Pure logic, zero dependencies, erasable
TypeScript. Pixels are `[r, g, b]` floats, nominally 0..1; buffers are
8-bit RGB/RGBA `Uint8ClampedArray` (alpha preserved; pass `channels`
when a buffer length is divisible by both 3 and 4).

## Conventions (fixed here, ColourIR leaves them open)

- Wheels: lift additive + shadow-weighted (neutral `[0,0,0]`), gamma an
  exponent (neutral `[1,1,1]`), gain multiplicative (neutral `[1,1,1]`).
- `temperature`/`tint` are −100..100, 0 neutral; positive temperature warms,
  positive tint goes magenta.
- CDL is ASC: `(slope·in + offset)^power`, then saturation around Rec.709
  luma. Order: temp/tint → exposure/contrast → wheels → CDL → curves →
  HSL qualifiers → vibrance. Final clamp 0..1 unless `{ clamp: false }`.

## API

- **Grade nodes** (`src/grade.ts`) — `GradeNode extends ColourIR` adding
  exposure/contrast/vibrance, `curves` (master/R/G/B point arrays),
  `hslQualifiers`; `GradePipeline` for node chains. `identityGrade`,
  `createGradeNode` (fills defaults), `gradeNodeFromColourIR`, `toColourIR`
  (strip node fields for a `colour.upsertGrade` op), `isIdentityGrade`.
  `evaluateCurve` (monotone cubic, no overshoot), `buildCurveLut`,
  `sampleCurveLut`, `rgbToHsl`/`hslToRgb`, `qualifierWeight` (hue ranges
  may wrap), `applyGradeToPixel`, `applyGradeToBuffer`,
  `applyPipelineToPixel/Buffer`.
- **.cube LUTs** (`src/cube.ts`) — `parseCube`, `serializeCube` (round-trip),
  `identityCube`, `cubeFromGrade` (bake any grade incl. qualifiers),
  `applyCubeToPixel` (trilinear, domain-aware, intensity blend),
  `applyCubeToBuffer`. 1D cubes are rejected with a clear error.
- **Grade match** (`src/match.ts`) — `imageStats(pixels | buffer)`,
  `matchGrade(source, reference)` → `ColourIR` whose CDL slope/offset move
  source mean/std onto the reference (Reinhard transfer as CDL; saturation
  left at 1), subject to the slope clamp (`slopeRange`, default 0.25..4)
  and to output clamping when the grade is applied normally — exact
  mean/std is not guaranteed for out-of-range inputs. `statsError`,
  `statsAfterGrade`.
- **Scopes** (`src/scopes.ts`) — `histogram`, `waveform(buffer, w, h)`,
  `vectorscope` (BT.601 Cb/Cr grid), `scopeSum`. Plain `Uint32Array` counts;
  every channel sums to the pixel count.
- **Export** (`src/export.ts`) — `createOcioConfig({grade, …})`: a
  JSON-serialisable OCIO-v2-shaped object (roles/colorspaces/displays/
  views/looks, CDL/File/ExposureContrast transforms) with
  `validateOcioConfig` and `ocioConfigToYaml`. This is OCIO-*ready data*,
  not an OpenColorIO implementation. `ffmpegFilterForGrade(grade, {lutPath})`
  → `{ filter, approximations }`: wheels→`colorbalance`, temp/tint→
  `colorchannelmixer`, exposure/contrast/saturation→`eq`, CDL+curves sampled
  into `curves`, LUT→`lut3d`. Anything ffmpeg cannot express (HSL
  qualifiers, LUT intensity) is listed in `approximations`, never silently
  dropped. `ffmpegFilterForCube(path)` for a bare LUT.

## Tests

`node --test test/*.test.ts`
