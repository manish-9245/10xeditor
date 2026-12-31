# Golden expectations

Checked-in expected outputs for `tests/integration/golden.test.ts`.
Fixtures are **generated** by that test from fixed inputs/seeds — these
JSON files are the reviewed expectations, not input blobs.

| File | What it pins |
|---|---|
| `ffmpeg.json` | lavfi solid/testsrc2 pixel statistics + encoded mp4 probe metadata (tolerances, no byte hash) |
| `music.json` | Seeded lofi score shape, WAV header, RMS/peak, WAV sha256 |
| `captions.json` | Exact SRT/VTT serialisation text + hashes, round-trip |
| `grade-lut.json` | Grade baked to a 5³ `.cube` LUT: sampled values + text hash |
| `director-plan.json` | Director plan steps + diff summary for a fixed project/prompt |

Each file carries `meta` (inputs, why these comparisons), `tolerances`
(absolute numeric tolerances by dotted data path — part of the reviewed
expectation), and `data`.

## Updating

```sh
npm run test:goldens:update   # local only; refuses in CI
git diff tests/golden/        # review every changed value like code
node --test tests/integration/golden.test.ts
```

On mismatch, actual/expected/diff artefacts are written to
`test-out/golden/`. Never update a golden to silence an unexplained
failure — see the golden review workflow in `docs/testing.md`.
