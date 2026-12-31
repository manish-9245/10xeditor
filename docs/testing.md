# Testing 10xeditor

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-director.svg" width="48" height="45" style="max-width:100%;height:auto" alt="Dex holding a clapperboard, directing the edit" /></p>

> **Purpose:** How this repo proves it works: unit, integration, goldens, and what to do when something goes red.
>
> [← Docs index](README.md) · [Project README](../README.md)


How this repo proves it works, how to run every layer, and what to do when
something goes red. The short version: **deterministic, generated fixtures;
no retries hiding bugs; every failure leaves an artefact and a reproduction
command; goldens are reviewed like code.**

## TL;DR — commands

```sh
npm test                    # unit suite (packages/*/test, apps/daemon/test)
npm run test:integration    # integration suite (tests/integration/*.test.ts, incl. goldens)
npm run test:all            # unit, then integration
npm run test:report         # unit + integration + coverage -> test-out/report.md (+ .json, raw TAP)
node scripts/test-report.mjs --unit
node scripts/test-report.mjs --integration
node scripts/test-report.mjs tests/integration/golden.test.ts   # one file, with report
node --test tests/integration/golden.test.ts                    # one file, plain
node --test --test-name-pattern='golden: seeded music' tests/integration/golden.test.ts
npm run test:goldens:update # regenerate tests/golden/*.json (local only; refuses in CI)
npm run typecheck           # tsc --noEmit (see "Known gaps" — integration tests not yet included)
```

Prerequisites: Node ≥ 22.18 (CI runs 22 + 24; numbers below measured on
Node 24). `ffmpeg` + `ffprobe` on PATH for media tests and the ffmpeg
golden — without them that golden **skips loudly** (listed in the report,
never a silent pass) and several engine/ingest/photo tests cannot run.
No network, no API key, and no model are required by any test: that is a
product guarantee ("no key required"), so the test suite must prove the
product works in exactly that state.

## The testing trophy

Not a pyramid: 10xeditor's risk lives in the seams (IR ops crossing
packages, daemon HTTP, MCP tools, ffmpeg subprocesses, persistence), so
integration carries the most weight, with a broad unit base underneath
and a thin, honest end-to-end layer on top.

```
                    ┌─────────────────────────────┐
                    │  E2E / visual / a11y        │  planned (Playwright not
                    │  (studio in a real browser) │  installed yet — see below)
                  ┌─┴─────────────────────────────┴─┐
                  │  Integration                    │  tests/integration/
                  │  hero · contract · mcp ·        │  cross-package, daemon,
                  │  property · persistence ·       │  MCP, real ffmpeg,
                  │  packages · ingest-security ·   │  generated media
                  │  golden                         │
                ┌─┴─────────────────────────────────┴─┐
                │  Unit                               │  packages/*/test/
                │  pure logic, parsers, maths,        │  apps/daemon/test/
                │  seeded generation, error shapes    │  258 tests / 22 files
                └─────────────────────────────────────┘
        Static layer underneath everything: tsc typecheck, erasable-TS
        rule (Node type stripping), pack/schema validation.
```

| Layer | Where | Proves | Does **not** prove |
|---|---|---|---|
| Static | `npm run typecheck`, pack validation | Types line up; source runs under Node type stripping; pack manifests are schema-valid | Anything about runtime behaviour |
| Unit | `packages/*/test/*.test.ts`, `apps/daemon/test/*.test.ts` | Each package's contract in isolation: op inverses/undo, SRT/VTT round-trips, grade maths, seeded music determinism, provider routing, error codes | That packages compose; that ffmpeg/HTTP/MCP wiring works |
| Integration | `tests/integration/*.test.ts` | The seams: a hero flow end-to-end through real packages, daemon/MCP contracts over the wire, property invariants over generated projects, persistence under concurrency, ingest security boundaries, golden outputs | Browser UX, visual quality, real-user media variety |
| Golden | `tests/integration/golden.test.ts` + `tests/golden/*.json` | Output *stability*: media stats, WAV header/RMS, caption text, LUT values, Director plan diffs don't drift unnoticed | That the output is *good* — a golden can faithfully record a bug (see review workflow) |
| E2E/visual/a11y | planned, `apps/studio` | Studio renders, keyboard/ARIA behaviour, visual regressions | — (not installed yet; plan below) |

Current integration files: `hero`, `contract`, `mcp`, `property`,
`persistence-concurrency`, `packages`, `golden` (plus `helpers.ts`);
`ingest-security` is part of the same suite design. `npm run
test:integration` runs whatever `tests/integration/*.test.ts` contains —
new files are picked up automatically. The unit report runner
(`scripts/test-report.mjs --unit`) *scans* `packages/*/test` and
`apps/*/test` rather than parsing the `npm test` script, so if a new
package's tests show up in the report but not in `npm test`, that
discrepancy is a bug in the `test` script (and in `tsconfig.json`
includes) — fix both when adding a package.

## What each integration suite is for

- **hero** — the demo path a new user actually walks (project → edit →
  captions/grade/music → export-shaped artefacts) through real packages,
  no mocks. If hero is red, the product story is broken, whatever unit
  tests say.
- **contract** — daemon HTTP and shared-shape contracts: request/response
  schemas, status codes, error envelopes. Contract tests pin the *wire*,
  so studio/MCP/daemon can refactor internals freely.
- **mcp** — the MCP server as a coding tool sees it: tool list, schemas,
  a plan/apply round-trip over stdio. This is the "bring your own brain"
  guarantee, tested as an external client would experience it.
- **property** — invariants over many generated inputs (seeded, so a
  failure reproduces exactly): op apply/undo round-trips, caption
  parse∘serialise identity, grade identity/monotonicity, music stays in
  key/range. Example-based tests check points; properties check the space.
- **persistence-concurrency** — concurrent saves/loads, crash-shaped
  interruptions, no torn writes, last-writer semantics are explicit.
- **packages** — pack loading/validation/SDK behaviour against the
  example packs in `packages/packs/examples`.
- **ingest-security** — URL/SSRF boundaries, redirect and content-type
  traps, path traversal, oversized/hostile references. Security tests
  assert *refusals* with specific error codes, not just "didn't crash".
- **golden** — see below.

## Golden tests

`tests/integration/golden.test.ts` generates fixtures from fixed inputs
and compares them to checked-in JSON in `tests/golden/`:

| Golden | Generated from | Compared how |
|---|---|---|
| `ffmpeg.json` | lavfi `color=0x336699` + `testsrc2`, 64×48@10, 0.5s; testsrc2+sine encoded to mp4 (native mpeg4/aac) | Raw-frame mean/std RGB + per-frame luma, ffprobe stream metadata — **numeric tolerances, never a byte hash** (encoders differ by ffmpeg build) |
| `music.json` | `generateMusic({genre:'lofi',seed:42,bars:2,bpm:82,key:'F major'})` rendered at 22050 Hz | Track/note shape, WAV header fields, RMS/peak (tolerances), WAV sha256 (exact — pure-JS seeded synth; the test renders twice and asserts byte-identity before trusting the hash) |
| `captions.json` | 4 fixed cues (multiline, unicode, >1h) | Exact SRT + VTT text and sha256, parse round-trip |
| `grade-lut.json` | Fixed grade node (CDL/wheels/temp/curve/HSL qualifier) baked `cubeFromGrade(size 5)` | Sampled lattice + applied-pixel values (±0.0005), `.cube` text sha256 |
| `director-plan.json` | Fixed talking-head project + fixed prompt, builtin brain, pinned clock | Steps, op counts/types, flagged steps, before/after stats, diff summaries. Plan id/createdAt/fingerprint excluded on purpose (counter + clock) |

Rules that keep goldens honest:

1. **Generated, not committed blobs.** Inputs live in the test; the
   golden is readable JSON, so review is a diff, not a binary shrug.
2. **Tolerances live in the checked-in file.** Widening one is a reviewed
   diff. Tolerances absorb platform/encoder wobble (e.g. solid colour
   reads back ~49/100/151 after YUV range conversion, hence ±3), never
   logic changes.
3. **Hashes only for pure functions of the input** (text serialisation,
   seeded synth WAV). Encoded media is compared by statistics/metadata.
4. **Mismatch = artefacts.** `test-out/golden/<case>.{expected,actual}.json`
   + `<case>.diff.txt` (and the actual mp4 for ffmpeg), plus update
   instructions in the failure message.

### Golden review workflow

```sh
node --test tests/integration/golden.test.ts   # red: read the mismatch list
cat test-out/golden/<case>.diff.txt            # expected vs actual, line diff
# Ask: is every changed value explained by my code change?
npm run test:goldens:update                    # regenerates + prints per-file diff summary
git diff tests/golden/                         # review like code — this is the real gate
node --test tests/integration/golden.test.ts   # confirm green, twice if determinism is in doubt
```

- `scripts/update-goldens.mjs` **refuses to run in CI** (and the test
  itself refuses `UPDATE_GOLDENS=1` in CI): a job that rewrites its own
  expectations can never fail.
- Never update goldens to make an unexplained red go green. An
  unexplained golden diff *is* the bug report.
- A golden change in a PR needs a sentence in the PR description saying
  why the new output is correct. Reviewers: read the golden diff first;
  it is often the clearest statement of what the PR actually does.
- Adding a case: fixed inputs + seed in the test, tolerances justified in
  `meta.notes`, run update, review the created file before committing.

## Determinism rules (all layers)

Flaky tests are usually non-deterministic tests. Every test must obey:

1. **Seed everything.** RNGs take explicit seeds (`seededRng`, music
   `seed:`); property tests print their seed on failure. No
   `Math.random()` in tests or in code paths under test.
2. **Pin clocks and ids.** Pass `now:` / fixed ids (`createProject(...,
   {id, now})`, `new Director({now})`). Never assert on wall-clock
   timestamps, generated ids, or plan counters — exclude or inject them.
3. **No network.** Providers/ingest are stubbed or pointed at localhost
   fixtures. A test that needs the internet is a monitoring job, not a test.
4. **Isolated filesystem.** `mkdtemp` under `os.tmpdir()`, cleaned up in
   `finally`. Never write into the repo (except `test-out/` artefacts),
   never depend on test execution order or shared state between files.
5. **Ephemeral ports.** Daemon tests bind port 0 and read the assigned
   port; fixed ports flake under parallel runs.
6. **Small media.** Generated fixtures stay tiny (64×48, 0.5s, 22050 Hz).
   If a test needs big media to prove its point, the point is probably
   about performance — see perf budgets, and keep it out of the default suite.
7. **Tolerances for floats/media, exactness for text/ids/counts.** State
   the tolerance and why; `assert.equal` on a float is a future flake.
8. **Order independence.** Sort sets before comparing; don't assert on
   object key order, map iteration of unordered inputs, or readdir order.

## Flake policy

- **No retries to green.** CI never re-runs a failed test hoping it
  passes; a retry that hides a 1-in-20 failure hides a real bug 19 times
  out of 20. Re-running is for *classification* (does it reproduce
  locally? on the other OS/Node?), and the classification goes in the issue.
- **A flake is a bug with a label.** File it the day it flakes: test name,
  reproduction command (from `test-out/report.md`), CI link/artefacts,
  suspected non-determinism source from the list above.
- **Quarantine is explicit and temporary.** If a flake blocks everyone,
  mark it `{ skip: "quarantined: <issue>, owner <name>, expires <date ≤14d>" }`.
  Skips are listed in every report — quarantine is visible, never silent.
  Expired quarantine = fix it or delete the test with a written reason;
  it does not renew by inertia.
- **Skips need reasons.** Environment skips (e.g. ffmpeg missing) say what
  is missing. In CI, where ffmpeg is installed, a golden skip is itself a
  failure signal (the CI snippet below asserts `skipped == 0` for goldens).
- **Timing assertions are budgets, not sleeps.** Never `sleep(100)` then
  assert; poll a condition with a deadline, or assert on state, not time.

## Fault injection

Happy paths are table stakes; 10xeditor runs on user machines with
missing ffmpeg, full disks, hostile URLs and half-written files. Each
fault below should have (or gain) a test asserting the *error shape*
(code, message, no partial writes, project state unchanged):

| Fault | Inject by | Assert |
|---|---|---|
| ffmpeg/ffprobe missing or failing | PATH without ffmpeg; stub binary exiting non-zero | Clear actionable error naming ffmpeg; no partial output file; golden skips loudly |
| Corrupt/truncated media | Truncated generated mp4/WAV, wrong magic bytes | Parse error with code, not a crash or silent empty result |
| Disk full / read-only target | Read-only tmp dir; output path in a non-writable dir | Error surfaces; input file untouched; no temp litter |
| Overwrite-the-input render | Output path == input path | Refused before encoding starts |
| Daemon port clash / second instance | Bind the same port twice | Second instance fails clearly or picks the documented behaviour |
| Concurrent project saves | Parallel writers (persistence-concurrency suite) | No torn JSON; documented last-writer/atomic-rename semantics |
| Provider timeout / malformed reply | Stub brain/provider returning garbage, hanging, 500s | Director plan invalid/deferred with reason; project unmutated |
| MCP malformed frames | Garbage lines, wrong JSON-RPC shapes over stdio | Protocol error response; server stays alive for the next request |
| Ingest SSRF/traversal | Private IPs, redirect-to-private, `../` paths, huge content-length | Refusal with security error code; nothing fetched/written |
| Pack with hostile manifest | Traversal paths, oversized/duplicate entries in a fixture pack | Validation error listing every problem, nothing installed |
| Clock/id weirdness | Pinned clocks at boundaries (midnight, >1h captions) | Timestamps format/parse correctly (golden captions cover >1h) |

When fixing a production fault, add the injection test *first* and watch
it fail — that is the regression test.

## Performance budgets

Measured 2026-12-31, Node v24.22.1, this repo (coverage on, which slows
media tests noticeably — golden file: ~1.2s plain, ~6s under coverage):

- Unit: 258 tests / 22 files, all passing, **~32–39s wall** via
  `test-report --unit` (concurrency 4, coverage on). Slowest single tests
  are real-ffmpeg ones (ingest/engine, ~6–7.5s under coverage).
- Golden file: 5 tests, **~1.2s** plain.
- Budgets (review triggers, not auto-fail — yet):
  - Single unit test **> 2s** plain: justify or shrink the fixture.
  - Single test **> 10s**: move to integration/perf, out of the default unit path.
  - Unit suite **> 60s** wall in CI, integration **> 180s**, golden **> 10s**:
    shard or shrink before adding more.
  - `test:report` slowest-10 tables are the budget dashboard; check them
    when a suite starts feeling slow instead of guessing.
- Perf *regression* tests (render throughput, synth render time, LUT
  apply on a full frame) belong in a separate, opt-in run on known
  hardware — shared CI runners are too noisy for tight thresholds.
  Assert order-of-magnitude ceilings there (e.g. "renders 0.5s of 64×48
  in < 5s"), never millisecond precision.

## Coverage: measured, with honest thresholds

Method: `node scripts/test-report.mjs --unit` on 2026-12-31, Node
v24.22.1. The runner executes each test file separately with
`--experimental-test-coverage`, parses the TAP coverage block, and merges
per source file by taking the best-line-coverage run (per-metric max
would inflate branch%, which Node reports as 100% for imported-but-uncalled
files). Package numbers are weighted by source lines. **These are lower
bounds on true union coverage** — a line covered only when two files run
in one process is under-counted. Files never imported by any test are
invisible in this table, not 0%.

| Package | Line % (≥) | Branch % | Funcs % | Floor (line %) | Worst file |
|---|---:|---:|---:|---:|---|
| apps/daemon | 82.6 | 71.0 | 86.0 | 75 | `ingest-routes.ts` 65.3 |
| packages/captions | 95.8 | 78.6 | 90.3 | 90 | `whisper.ts` 86.9 |
| packages/colour | 95.6 | 74.1 | 88.8 | 90 | `cube.ts` 89.5 |
| packages/core-ir | 87.4 | 72.4 | 89.8 | 80 | `validate.ts` 73.3 |
| packages/craft | 93.6 | 81.7 | 92.9 | 85 | `evaluate.ts` 87.2 |
| packages/director | 88.8 | 76.3 | 79.6 | 80 | `qc.ts` 75.6 |
| packages/engine | 93.2 | 72.8 | 84.0 | 85 | `render.ts` 89.2 |
| packages/ingest | 85.3 | 59.9 | 73.6 | 80 | `ytdlp.ts` 66.5 |
| packages/mcp-server | 84.0 | 84.2 | 88.5 | 75 | `server.ts` 72.3 |
| packages/music | 97.5 | 81.5 | 94.6 | 90 | `theory.ts` 95.2 |
| packages/packs | 91.2 | 77.5 | 78.4 | 85 | `validate.ts` 85.1 |
| packages/photo | 96.8 | 82.7 | 96.6 | 90 | `transform.ts` 80.0 |
| packages/providers | 97.8 | 84.5 | 93.4 | 90 | `secrets.ts` 92.0 |

Unit suite at measurement: **258 passed, 0 failed, 0 skipped, 0 todo.**

Threshold policy:

- Floors are set ~5 points below measured, rounded down: they exist to
  catch *regressions* (a deleted test file, an untested new module), not
  to force coverage theatre. Raising a floor is a normal PR; lowering one
  needs a written reason.
- New package/module: land with tests at or above the global gate, or
  state the exception in the PR.
- Coverage is a smoke alarm, not a quality score: 100% line coverage of
  a wrong assertion is still wrong. Pair with mutation spot-checks below.
- Exact union coverage + gating (single invocation; verified syntax —
  `--test-coverage-lines` exits 1 below threshold):

```sh
node --test --experimental-test-coverage \
  --test-coverage-include='packages/*/src/**' \
  --test-coverage-include='apps/daemon/src/**' \
  --test-coverage-exclude='**/test/**' \
  --test-coverage-lines=85 --test-coverage-branches=60 \
  --test-coverage-functions=75 \
  packages/*/test/*.test.ts apps/daemon/test/*.test.ts
```

Global gate (85/60/75) is deliberately below the measured lower bounds
until a union number is recorded in CI; tighten it from real CI data,
not optimism.

## Mutation spot-checks

Coverage says code ran; mutation says tests would *notice* if it broke.
No mutation framework is installed (Stryker would be the candidate —
evaluate only if manual checks keep finding survivors; it must support
erasable TS + Node test runner without a build step to fit this repo).
Until then, manual spot-checks, ~15 minutes, per release or per risky PR:

1. Pick a behaviour-critical function. Introduce one small, plausible
   mutant from the table. Run only the relevant test file(s).
2. **Killed** (a test fails): good — revert, record it. **Survived**
   (all green): you found a test gap — write the test that kills it,
   keep the test, revert the mutant.
3. Never commit a mutant. `git diff` before and after; the only lasting
   change is a new/strengthened test.

| Area | Example mutant | Should be killed by |
|---|---|---|
| core-ir ops | Undo inverse drops `inMs: null` clearing | op round-trip/property tests |
| captions | SRT separator `,` → `.`; cue sort unstable | captions unit + golden text |
| colour | CDL order swapped (power before offset); saturation around wrong luma | colour unit + grade-lut golden |
| music | Seed ignored (fixed RNG); velocity clamp removed | music determinism + golden hash/RMS |
| director | Confidence threshold `0.7` → `0.5`; stale-plan check removed | director craft/cubic tests + plan golden |
| engine/ingest | Overwrite-input guard removed; SSRF private-IP check inverted | engine guards + ingest-security |
| daemon/mcp | Error envelope drops `code`; auth/origin check bypassed | contract + mcp suites |
| persistence | Atomic rename → direct write | persistence-concurrency |

Record spot-checks in the PR/release notes: mutant, file, killed-by or
gap-test-added. A surviving mutant in a *security* check is a release blocker.

## Accessibility & visual regression (plan — not installed)

Honest status: **Playwright is not installed** (no dependency in root or
`apps/studio/package.json`), there are no browser tests today, and the
studio is verified by typecheck + Vite build only. The plan, in order:

1. Install (studio workspace, dev-only):
   ```sh
   cd apps/studio
   npm i -D @playwright/test @axe-core/playwright
   npx playwright install --with-deps chromium   # CI; locally: npx playwright install chromium
   ```
2. Serve the built studio (`npm run build && npm run preview`) against a
   daemon seeded with a fixed fixture project (deterministic ids/clock,
   generated media) — never against a developer's real `.tenx-data`.
3. **Functional/a11y specs first** (higher value than pixels): keyboard-only
   path through import → timeline → captions → export; focus visible and
   trapped correctly in dialogs/command palette; `axe` scan per major
   panel (timeline, colour, music, captions, agent chat) with zero
   critical/serious violations as the gate; reduced-motion respected;
   200% zoom / narrow viewport layout doesn't clip controls.
4. **Visual regression second**: screenshot the same seeded panels;
   freeze animations (Dex, transitions) via `prefers-reduced-motion` +
   CSS injection, mask clocks/waveform playheads, pin fonts, one
   browser + one OS for baselines initially (font rendering differs
   cross-OS — baselines per OS or accept noise with
   `maxDiffPixelRatio` ~0.01 and review every diff image).
5. Baselines are goldens: same review workflow as `tests/golden/` —
   update locally (`--update-snapshots`), review image diffs in the PR,
   never auto-update in CI. Upload diff artefacts on failure.
6. Keep it a separate CI job (`studio-e2e`), not in `test:all`, until
   runtime and flake rate are known; then promote to a required check.

## Failure artefact workflow

Every red run should be debuggable without re-running:

- `npm run test:report` writes `test-out/report.md` (human),
  `test-out/report.json` (machine), and raw TAP per file in
  `test-out/tap/`. Failures include an error excerpt and a one-test
  reproduction command; crashed/timed-out files include stderr tail.
- Golden mismatches write `test-out/golden/<case>.{expected,actual}.json`
  + `<case>.diff.txt` (+ actual media where relevant).
- `test-out/` is gitignored. In CI, upload it as an artefact on failure
  (snippet below) with short retention.
- Local loop: reproduce one test → fix → run its file → run its suite →
  `test:all` before pushing. If it only fails in the full suite, suspect
  shared state/order dependence and say so in the issue — that's a
  determinism bug, not bad luck.
- Exit codes: test scripts exit non-zero on any failure/crash;
  `test-report` uses 1 = failures, 2 = usage/discovery error, 0 = pass
  (skips/todos reported, not failing).

## Running subsets

```sh
node --test packages/colour/test/colour.test.ts                 # one unit file
node --test --test-name-pattern='undo' packages/core-ir/test/*.test.ts
node scripts/test-report.mjs --unit --no-coverage               # faster report
node scripts/test-report.mjs --integration --concurrency 2
node scripts/test-report.mjs tests/integration/hero.test.ts tests/integration/golden.test.ts
npm run test:integration                                        # all integration
```

## CI gating & sharding (paste-ready)

There is a staged workflow in `docs/ci/ci.yml`; the snippet below is the
testing-focused target shape (sharded unit/integration/golden, coverage
gate, artefact upload). It lives here, **not** in `.github/workflows/`,
because the Muse GitHub App lacks the `workflows` permission — a
maintainer pastes it to `.github/workflows/ci.yml` once (see
`docs/ci/README.md`). Merge with the existing staged workflow's studio
build + DCO jobs rather than replacing them blindly.

Gating policy: unit + integration + golden + typecheck are required on
every PR; coverage gate required but with the conservative global
thresholds above; studio build required; e2e/a11y becomes required only
after the Playwright plan lands and proves stable. `fail-fast: false`
everywhere — one red shard must not hide the others.

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  unit:
    name: unit (node ${{ matrix.node }}, ${{ matrix.os }})
    runs-on: ${{ matrix.os }}
    timeout-minutes: 15
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-latest, macos-latest]
        node: [22, 24]
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: ${{ matrix.node }}
          cache: npm
      - name: Install ffmpeg (media tests)
        run: |
          if [ "$RUNNER_OS" = "Linux" ]; then
            sudo apt-get update && sudo apt-get install -y ffmpeg
          else
            brew install ffmpeg
          fi
          ffmpeg -version | head -1
      - run: npm ci
      - name: Typecheck
        run: npm run typecheck
      - name: Unit tests
        run: npm test

  integration:
    name: integration (${{ matrix.shard }})
    runs-on: ubuntu-latest
    timeout-minutes: 20
    strategy:
      fail-fast: false
      matrix:
        # Shard by file so one slow/failing suite doesn't block the rest.
        # Add new integration files here (or switch to a glob shard).
        shard:
          - hero
          - contract
          - mcp
          - property
          - persistence-concurrency
          - packages
          - ingest-security
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
      - name: Install ffmpeg
        run: sudo apt-get update && sudo apt-get install -y ffmpeg
      - run: npm ci
      - name: Integration shard
        run: node scripts/test-report.mjs "tests/integration/${{ matrix.shard }}.test.ts"
      - name: Upload test artefacts
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: test-out-integration-${{ matrix.shard }}
          path: test-out/
          retention-days: 7

  golden:
    name: golden (deterministic outputs)
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
      - name: Install ffmpeg
        run: sudo apt-get update && sudo apt-get install -y ffmpeg
      - run: npm ci
      # Twice: the second run is the determinism proof, not a retry.
      # (UPDATE_GOLDENS is never set in CI; update-goldens refuses there.)
      - name: Golden tests (run 1)
        run: node scripts/test-report.mjs tests/integration/golden.test.ts
      - name: Golden tests (run 2, determinism)
        run: node --test tests/integration/golden.test.ts
      - name: No golden may skip in CI (ffmpeg is installed)
        run: |
          node -e "const r=require('./test-out/report.json'); \
            if (r.totals.skipped > 0) { console.error('golden skipped in CI'); process.exit(1); }"
      - name: Upload golden diff artefacts
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: test-out-golden
          path: test-out/
          retention-days: 7

  coverage:
    name: coverage gate (unit, union)
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
      - name: Install ffmpeg
        run: sudo apt-get update && sudo apt-get install -y ffmpeg
      - run: npm ci
      - name: Coverage thresholds (see docs/testing.md)
        run: |
          node --test --experimental-test-coverage \
            --test-coverage-include='packages/*/src/**' \
            --test-coverage-include='apps/daemon/src/**' \
            --test-coverage-exclude='**/test/**' \
            --test-coverage-lines=85 --test-coverage-branches=60 \
            --test-coverage-functions=75 \
            packages/*/test/*.test.ts apps/daemon/test/*.test.ts
      - name: Full report (artefact, not a gate)
        if: always()
        run: node scripts/test-report.mjs --unit || true
      - name: Upload report
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: test-report
          path: test-out/
          retention-days: 7
```

Notes for whoever pastes this: keep the existing `studio` build and
`dco` jobs from `docs/ci/ci.yml`; if `ingest-security.test.ts` has not
landed yet, drop that shard until it does (a missing file fails the
shard loudly, by design); macOS integration can be added as a second
matrix axis once ffmpeg-via-brew runtime is acceptable.

## Known gaps (honest list)

- **No browser/e2e/visual/a11y tests yet** — Playwright plan above.
- **`tsconfig.json` does not include `tests/integration/`**, so
  `npm run typecheck` does not typecheck integration tests (they still
  run under Node type stripping). Fix for the tsconfig owner: add
  `"tests/integration"` to `include`. Golden test is written to
  typecheck cleanly once included.
- **Coverage numbers are lower bounds** (per-file merge) until the CI
  union job records real numbers; branch% in particular should be
  re-baselined from union data before tightening gates.
- **WAV golden hash** assumes float determinism of the pure-JS synth
  across platforms. RMS/peak tolerances in the same golden make a
  platform wobble diagnosable; if a platform legitimately diverges,
  the fix is a reviewed golden update or dropping the hash to
  statistics-only — never a silent tolerance widening.
- **No mutation framework, no perf-regression suite** — manual
  spot-checks and budgets above until the cost/benefit flips.
- **Studio (`apps/studio`) has no unit tests**; component logic that
  matters should move into packages (where it gets unit tests) or wait
  for the Playwright layer.

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.
