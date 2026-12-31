/**
 * Golden (snapshot) tests: deterministic, generated fixtures compared
 * against checked-in expectations in tests/golden/*.json.
 *
 * Design rules (see docs/testing.md §Golden tests):
 * - Fixtures are GENERATED here from fixed inputs/seeds — no binary blobs
 *   are checked in, so a golden diff is always a readable JSON diff.
 * - Encoded media is never byte-hashed: encoders differ across ffmpeg
 *   builds/versions. We compare probe metadata + pixel/sample statistics
 *   with explicit numeric tolerances instead.
 * - Hashes are used only where the bytes are a pure function of the input
 *   in this codebase (SRT/VTT text, .cube text, and the seeded synth WAV,
 *   which this file renders twice and asserts byte-identical before
 *   trusting its hash).
 * - On mismatch, actual/expected/diff artefacts land in
 *   test-out/golden/ and the failure message says how to review/update.
 * - UPDATE_GOLDENS=1 rewrites the goldens (local only; refused in CI).
 *   Prefer `npm run test:goldens:update`, which prints a diff summary.
 *
 * Erasable TypeScript only: runs directly under Node type stripping.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSrt, serializeSrt, serializeVtt, type Cue } from "../../packages/captions/src/index.ts";
import { applyCubeToPixel, createGradeNode, cubeFromGrade, serializeCube } from "../../packages/colour/src/index.ts";
import { createProject, type Project } from "../../packages/core-ir/src/index.ts";
import { Director } from "../../packages/director/src/index.ts";
import {
  encodeWav, generateMusic, musicDurationBeats, peakLevel, renderMusic, rmsLevel,
} from "../../packages/music/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const goldenDir = join(repoRoot, "tests", "golden");
const artefactDir = process.env.GOLDEN_OUT_DIR ?? join(repoRoot, "test-out", "golden");
const UPDATE = process.env.UPDATE_GOLDENS === "1";
const IN_CI = ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI", "TF_BUILD"]
  .some((k) => process.env[k] && process.env[k] !== "false" && process.env[k] !== "0");

/* ------------------------------------------------------------------ */
/* Golden comparison machinery                                         */
/* ------------------------------------------------------------------ */

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

interface GoldenFile {
  meta: { case: string; schemaVersion: 1; inputs: string; notes: string };
  /** Absolute numeric tolerances by dotted data path ("*" = array index
   *  or the default for every number). Missing path + no "*" => exact. */
  tolerances: Record<string, number>;
  data: Json;
}

const round = (n: number, dp = 6): number => {
  const r = Number(n.toFixed(dp));
  return Object.is(r, -0) ? 0 : r;
};
const sha256 = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex");

function toleranceFor(tolerances: Record<string, number>, path: string): number {
  if (path in tolerances) return tolerances[path];
  const wildcard = path.split(".").map((s) => (/^\d+$/.test(s) ? "*" : s)).join(".");
  if (wildcard in tolerances) return tolerances[wildcard];
  return tolerances["*"] ?? 0;
}

function compare(expected: Json, actual: Json, path: string,
  tolerances: Record<string, number>, out: string[]): void {
  if (out.length >= 50) return;
  const label = path || "(root)";
  if (typeof expected === "number" && typeof actual === "number") {
    const tol = toleranceFor(tolerances, path);
    if (!(Math.abs(expected - actual) <= tol)) {
      out.push(`${label}: expected ${expected}, got ${actual} (tolerance ±${tol})`);
    }
    return;
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      out.push(`${label}: expected array of ${expected.length}, got ${actual.length}`);
    }
    for (let i = 0; i < Math.min(expected.length, actual.length); i++) {
      compare(expected[i], actual[i], path ? `${path}.${i}` : `${i}`, tolerances, out);
    }
    return;
  }
  if (expected && actual && typeof expected === "object" && typeof actual === "object"
    && !Array.isArray(expected) && !Array.isArray(actual)) {
    const e = expected as Record<string, Json>;
    const a = actual as Record<string, Json>;
    for (const k of Object.keys(e)) {
      if (!(k in a)) out.push(`${label}.${k}: missing in actual`);
      else compare(e[k], a[k], path ? `${path}.${k}` : k, tolerances, out);
    }
    for (const k of Object.keys(a)) {
      if (!(k in e)) out.push(`${label}.${k}: unexpected in actual (${JSON.stringify(a[k])})`);
    }
    return;
  }
  if (expected !== actual) {
    out.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

/** Small LCS line diff: enough to eyeball a golden change, capped. */
function lineDiff(expectedText: string, actualText: string): string {
  const a = expectedText.split("\n");
  const b = actualText.split("\n");
  const dp: number[][] = Array.from({ length: a.length + 1 },
    () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lines: string[] = ["--- expected (tests/golden)", "+++ actual (generated now)"];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { lines.push(`  ${a[i]}`); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { lines.push(`- ${a[i]}`); i++; }
    else { lines.push(`+ ${b[j]}`); j++; }
    if (lines.length > 400) { lines.push("… diff truncated at 400 lines …"); return lines.join("\n"); }
  }
  while (i < a.length) lines.push(`- ${a[i++]}`);
  while (j < b.length) lines.push(`+ ${b[j++]}`);
  return lines.join("\n");
}

interface CaseResult {
  data: Json;
  /** Extra binary artefacts (e.g. the encoded mp4) saved only on mismatch. */
  artefacts?: Record<string, Uint8Array>;
}

function checkGolden(name: string, meta: GoldenFile["meta"],
  tolerances: Record<string, number>, result: CaseResult): void {
  const file = join(goldenDir, `${name}.json`);
  // Normalise through JSON so `undefined` fields (dropped on disk) cannot
  // exist in the in-memory actual but not in the checked-in golden.
  const data = JSON.parse(JSON.stringify(result.data)) as Json;
  const actual: GoldenFile = { meta, tolerances, data };
  const actualText = `${JSON.stringify(actual, null, 2)}\n`;

  if (UPDATE) {
    assert.ok(!IN_CI,
      "UPDATE_GOLDENS=1 is refused in CI: goldens are reviewed and updated "
      + "locally, then committed (see docs/testing.md §Golden review workflow).");
    mkdirSync(goldenDir, { recursive: true });
    const before = existsSync(file) ? readFileSync(file, "utf8") : null;
    writeFileSync(file, actualText);
    console.log(`golden ${name}: ${before === null ? "created" : before === actualText ? "unchanged" : "UPDATED"}`);
    return;
  }

  const writeArtefacts = (expectedText: string, mismatches: string[]): string => {
    mkdirSync(artefactDir, { recursive: true });
    writeFileSync(join(artefactDir, `${name}.expected.json`), expectedText);
    writeFileSync(join(artefactDir, `${name}.actual.json`), actualText);
    writeFileSync(join(artefactDir, `${name}.diff.txt`),
      `${mismatches.join("\n")}\n\n${lineDiff(expectedText, actualText)}\n`);
    for (const [fileName, bytes] of Object.entries(result.artefacts ?? {})) {
      writeFileSync(join(artefactDir, fileName), bytes);
    }
    return artefactDir;
  };
  const instructions = (dir: string): string =>
    `Artefacts (expected/actual/diff) written to ${dir}. `
    + "If this change is intentional: run `npm run test:goldens:update`, "
    + "review the tests/golden/ diff like code, and commit it with the "
    + "change that caused it. If it is not intentional, you found a regression.";

  if (!existsSync(file)) {
    const dir = writeArtefacts("(no golden file yet)\n", [`missing golden file tests/golden/${name}.json`]);
    assert.fail(`golden "${name}" has no checked-in expectation. ${instructions(dir)}`);
  }
  const expectedText = readFileSync(file, "utf8");
  let expected: GoldenFile;
  try {
    expected = JSON.parse(expectedText) as GoldenFile;
  } catch (e) {
    assert.fail(`tests/golden/${name}.json is not valid JSON: ${String(e)}`);
  }
  const mismatches: string[] = [];
  // Tolerances come from the CHECKED-IN file, so widening one is a reviewed diff.
  compare(expected.data, data, "", expected.tolerances ?? {}, mismatches);
  if (mismatches.length > 0) {
    const dir = writeArtefacts(expectedText, mismatches);
    assert.fail(
      `golden "${name}" mismatch (${mismatches.length} difference(s)):\n`
      + `${mismatches.slice(0, 20).join("\n")}\n${instructions(dir)}`,
    );
  }
}

/* ------------------------------------------------------------------ */
/* Case 1: ffmpeg lavfi — solid colour + testsrc2, raw stats + probe   */
/* ------------------------------------------------------------------ */

function runTool(cmd: string, args: string[]): { status: number | null; stdout: Buffer; stderr: string } {
  const r = spawnSync(cmd, args, { maxBuffer: 64 * 1024 * 1024 });
  return {
    status: r.status,
    stdout: (r.stdout as Buffer) ?? Buffer.alloc(0),
    stderr: r.stderr?.toString() ?? (r.error ? String(r.error) : ""),
  };
}

function frameStats(raw: Buffer, width: number, height: number): {
  frames: number; meanRgb: number[]; stdRgb: number[]; perFrameMeanLuma: number[];
} {
  const frameBytes = width * height * 3;
  assert.equal(raw.length % frameBytes, 0,
    `rawvideo length ${raw.length} is not a whole number of ${width}x${height} rgb24 frames`);
  const frames = raw.length / frameBytes;
  const sum = [0, 0, 0];
  const sumSq = [0, 0, 0];
  const perFrameMeanLuma: number[] = [];
  for (let f = 0; f < frames; f++) {
    let luma = 0;
    for (let i = f * frameBytes; i < (f + 1) * frameBytes; i += 3) {
      for (let c = 0; c < 3; c++) {
        const v = raw[i + c];
        sum[c] += v;
        sumSq[c] += v * v;
      }
      luma += 0.2126 * raw[i] + 0.7152 * raw[i + 1] + 0.0722 * raw[i + 2];
    }
    perFrameMeanLuma.push(round(luma / (width * height), 3));
  }
  const pixels = frames * width * height;
  const meanRgb = sum.map((s) => round(s / pixels, 3));
  const stdRgb = sum.map((s, c) => round(Math.sqrt(Math.max(0, sumSq[c] / pixels - (s / pixels) ** 2)), 3));
  return { frames, meanRgb, stdRgb, perFrameMeanLuma };
}

test("golden: ffmpeg lavfi solid/testsrc2 statistics + encoded probe metadata", (t) => {
  const ffmpeg = runTool("ffmpeg", ["-version"]);
  const ffprobe = runTool("ffprobe", ["-version"]);
  if (ffmpeg.status !== 0 || ffprobe.status !== 0) {
    // Loud skip, never a silent pass: CI installs ffmpeg (docs/testing.md),
    // so a skip there means the install step broke.
    t.skip("ffmpeg/ffprobe not on PATH — install ffmpeg to run this golden");
    return;
  }
  const W = 64;
  const H = 48;
  const rawArgs = (src: string): string[] => [
    "-v", "error", "-f", "lavfi", "-i", src,
    "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
  ];
  const solid = runTool("ffmpeg", rawArgs(`color=c=0x336699:s=${W}x${H}:r=10:d=0.5`));
  assert.equal(solid.status, 0, `ffmpeg solid colour failed: ${solid.stderr}`);
  const testsrc = runTool("ffmpeg", rawArgs(`testsrc2=s=${W}x${H}:r=10:d=0.5`));
  assert.equal(testsrc.status, 0, `ffmpeg testsrc2 failed: ${testsrc.stderr}`);

  // Encoded container: native mpeg4 + aac encoders only (no libx264
  // dependency, so this runs on minimal ffmpeg builds). Metadata and
  // duration are compared with tolerances; bytes are never hashed.
  const dir = mkdtempSync(join(tmpdir(), "10x-golden-"));
  try {
    const mp4 = join(dir, "golden.mp4");
    const enc = runTool("ffmpeg", [
      "-v", "error",
      "-f", "lavfi", "-i", `testsrc2=s=${W}x${H}:r=10:d=0.5`,
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=22050:d=0.5",
      "-shortest", "-c:v", "mpeg4", "-pix_fmt", "yuv420p", "-c:a", "aac",
      "-movflags", "+faststart", "-y", mp4,
    ]);
    assert.equal(enc.status, 0, `ffmpeg encode failed: ${enc.stderr}`);
    const probe = runTool("ffprobe", [
      "-v", "error", "-show_streams", "-show_format", "-of", "json", mp4,
    ]);
    assert.equal(probe.status, 0, `ffprobe failed: ${probe.stderr}`);
    const parsed = JSON.parse(probe.stdout.toString()) as {
      streams: Record<string, unknown>[];
      format: Record<string, unknown>;
    };
    const streams = parsed.streams.map((s) => ({
      codecType: String(s.codec_type),
      codecName: String(s.codec_name),
      width: typeof s.width === "number" ? s.width : null,
      height: typeof s.height === "number" ? s.height : null,
      sampleRate: s.sample_rate ? Number(s.sample_rate) : null,
      channels: typeof s.channels === "number" ? s.channels : null,
      nbFrames: s.nb_frames ? Number(s.nb_frames) : null,
      durationSec: round(Number(s.duration), 3),
    }));
    const mp4Bytes = readFileSync(mp4);
    checkGolden("ffmpeg",
      {
        case: "ffmpeg", schemaVersion: 1,
        inputs: "lavfi color=0x336699 64x48@10 0.5s; testsrc2 64x48@10 0.5s; "
          + "testsrc2+sine440 encoded mpeg4/aac mp4, ffprobe metadata",
        notes: "No byte hash: encoder output varies by ffmpeg build. Pixel "
          + "statistics and probe metadata with tolerances instead. "
          + "ffmpeg version is deliberately not recorded (it would churn the golden).",
      },
      {
        // Solid 0x336699 reads back ~49/100/151 after YUV range conversion;
        // ±3 absorbs ffmpeg-version conversion differences, std stays tight.
        "solid.meanRgb.*": 3, "solid.stdRgb.*": 1,
        "solid.perFrameMeanLuma.*": 3,
        "testsrc.meanRgb.*": 3, "testsrc.stdRgb.*": 5,
        "testsrc.perFrameMeanLuma.*": 3,
        "encoded.durationSec": 0.12,
        "encoded.streams.*.durationSec": 0.12,
        "encoded.streams.*.nbFrames": 1,
        "encoded.sizeKiB": 4,
      },
      {
        data: {
          solid: { width: W, height: H, fps: 10, ...frameStats(solid.stdout, W, H) },
          testsrc: { width: W, height: H, fps: 10, ...frameStats(testsrc.stdout, W, H) },
          encoded: {
            formatName: String(parsed.format.format_name),
            durationSec: round(Number(parsed.format.duration), 3),
            sizeKiB: round(mp4Bytes.length / 1024, 1),
            streams,
          },
        } as Json,
        artefacts: { "ffmpeg.actual.mp4": mp4Bytes },
      });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* Case 2: seeded music — score shape, WAV header, RMS/peak, hash      */
/* ------------------------------------------------------------------ */

test("golden: seeded music score + WAV header/RMS/peak/hash", () => {
  const opts = { genre: "lofi", seed: 42, bars: 2, bpm: 82, key: "F major" } as const;
  const renderOpts = { sampleRate: 22050, tailSec: 0.2, reverb: 0.22, delay: 0.12 };
  const music = generateMusic({ ...opts });
  const audio = renderMusic(music, renderOpts);
  const wav = encodeWav(audio);
  // Determinism proof before trusting a hash: a second full render of the
  // same seed must be byte-identical in this process.
  const wav2 = encodeWav(renderMusic(generateMusic({ ...opts }), renderOpts));
  assert.equal(sha256(wav2), sha256(wav),
    "seeded music render is not deterministic — fix that before updating this golden");

  const v = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const ascii = (off: number, len: number): string =>
    String.fromCharCode(...wav.subarray(off, off + len));
  const pitches = music.tracks.flatMap((tr) => tr.notes.map((n) => n.pitch));
  checkGolden("music",
    {
      case: "music", schemaVersion: 1,
      inputs: "generateMusic({genre:'lofi',seed:42,bars:2,bpm:82,key:'F major'}) "
        + "rendered at 22050Hz, tail 0.2s, reverb 0.22, delay 0.12",
      notes: "WAV sha256 is exact: the synth is pure JS with a seeded RNG and "
        + "this test renders twice asserting byte-identity. RMS/peak carry "
        + "tolerances so a float-platform wobble is diagnosable from the diff "
        + "even if the hash trips first.",
    },
    { rms: 0.002, peak: 0.002, durationMs: 1 },
    {
      data: {
        bpm: music.bpm,
        key: music.key ?? null,
        durationBeats: round(musicDurationBeats(music), 3),
        tracks: music.tracks.map((tr) => ({
          id: tr.id, instrument: tr.instrument ?? null, noteCount: tr.notes.length,
        })),
        totalNotes: pitches.length,
        pitchMin: Math.min(...pitches),
        pitchMax: Math.max(...pitches),
        wav: {
          riff: ascii(0, 4), wave: ascii(8, 4), fmt: ascii(12, 4),
          audioFormat: v.getUint16(20, true),
          channels: v.getUint16(22, true),
          sampleRate: v.getUint32(24, true),
          byteRate: v.getUint32(28, true),
          blockAlign: v.getUint16(32, true),
          bitsPerSample: v.getUint16(34, true),
          dataTag: ascii(36, 4),
          dataBytes: v.getUint32(40, true),
          totalBytes: wav.length,
          sha256: sha256(wav),
        },
        durationMs: round((audio.samples.length / audio.channels / audio.sampleRate) * 1000, 3),
        rms: round(rmsLevel(audio)),
        peak: round(peakLevel(audio)),
      } as Json,
    });
});

/* ------------------------------------------------------------------ */
/* Case 3: caption SRT/VTT golden text                                 */
/* ------------------------------------------------------------------ */

test("golden: caption SRT/VTT serialisation text", () => {
  const cues: Cue[] = [
    { startMs: 0, endMs: 1800, text: "Hello — welcome to 10xeditor." },
    { startMs: 2000, endMs: 4200, text: "Two lines\nstay two lines." },
    { startMs: 65_000, endMs: 67_250, text: "Ünïcode, émojis 🎬 and punctuation!" },
    { startMs: 3_661_000, endMs: 3_663_500, text: "Past the one-hour mark." },
  ];
  const srt = serializeSrt(cues);
  const vtt = serializeVtt(cues);
  const reparsed = parseSrt(srt);
  checkGolden("captions",
    {
      case: "captions", schemaVersion: 1,
      inputs: "4 fixed cues (multiline, unicode, >1h timestamp) via serializeSrt/serializeVtt",
      notes: "Exact text + sha256: serialisation is a pure string function, "
        + "so any diff is a real format change a player would see.",
    },
    {},
    {
      data: {
        cueCount: cues.length,
        srt, srtSha256: sha256(srt),
        vtt, vttSha256: sha256(vtt),
        roundTrip: reparsed.map((c) => ({
          startMs: c.startMs, endMs: c.endMs, text: c.text,
        })),
      } as Json,
    });
});

/* ------------------------------------------------------------------ */
/* Case 4: grade -> .cube LUT golden values                            */
/* ------------------------------------------------------------------ */

test("golden: grade baked to .cube LUT values", () => {
  const grade = createGradeNode({
    id: "grade_golden", name: "Golden Warm",
    cdl: { slope: [1.06, 1.0, 0.9], offset: [0.01, 0, -0.01], power: [0.98, 1.0, 1.03], saturation: 1.12 },
    wheels: { lift: [0, 0.01, 0.03], gamma: [1.02, 1, 0.98], gain: [1.04, 1, 0.96] },
    temperature: 18, tint: -4, exposure: 0.1, contrast: 0.08, vibrance: 0.15,
    curves: { master: [{ x: 0, y: 0.02 }, { x: 0.5, y: 0.54 }, { x: 1, y: 0.98 }] },
    hslQualifiers: [{
      id: "reds", name: "Reds", hue: [350, 20], saturation: [0.2, 1], lightness: [0.1, 0.9],
      softness: 0.25, adjustment: { saturationScale: 1.15, gain: [1.05, 0.98, 0.98] },
    }],
  });
  const lut = cubeFromGrade(grade, 5);
  const cubeText = serializeCube(lut, { precision: 6 });
  const lattice = [0, 1, 30, 62, 93, 124].map((entry) => ({
    entry,
    rgb: [0, 1, 2].map((c) => round(lut.data[entry * 3 + c])),
  }));
  const pixels: [number, number, number][] = [
    [0, 0, 0], [0.25, 0.5, 0.75], [1, 0.2, 0.1], [0.9, 0.9, 0.9], [0.5, 0.5, 0.5],
  ];
  checkGolden("grade-lut",
    {
      case: "grade-lut", schemaVersion: 1,
      inputs: "fixed GradeNode (CDL+wheels+temp/tint+exposure/contrast/vibrance"
        + "+master curve+red HSL qualifier) baked via cubeFromGrade(size 5)",
      notes: "Sampled lattice/applied values with ±0.0005 tolerance (float "
        + "order-of-operations may wobble); .cube text hash is exact because "
        + "serialisation rounds to 6dp strings.",
    },
    {
      "lattice.*.rgb.*": 0.0005,
      "applied.*.out.*": 0.0005,
    },
    {
      data: {
        size: lut.size,
        title: lut.title ?? null,
        domainMin: [...lut.domainMin],
        domainMax: [...lut.domainMax],
        lattice,
        applied: pixels.map((p) => ({
          in: [...p],
          out: applyCubeToPixel(p, lut).map((n) => round(n)),
        })),
        cubeLineCount: cubeText.split("\n").filter(Boolean).length,
        cubeHead: cubeText.split("\n").slice(0, 2),
        cubeSha256: sha256(cubeText),
      } as Json,
    });
});

/* ------------------------------------------------------------------ */
/* Case 5: Director plan diff summary for a fixed project              */
/* ------------------------------------------------------------------ */

function goldenProject(): Project {
  const project = createProject("Golden talking head", {
    id: "proj_golden", now: "2026-01-01T00:00:00.000Z",
    width: 1080, height: 1920, fps: 30,
  });
  project.assets.push({
    id: "asset_v", kind: "video", name: "take.mp4",
    uri: "file:///take.mp4", durationMs: 30_000,
  });
  const words = ([
    ["Hello", 0, 500], ["um", 600, 800], ["world", 900, 1400],
    ["again", 3000, 3500], ["friends", 3600, 4200], ["this", 4300, 4700],
    ["is", 4800, 5100], ["the", 5200, 5500], ["show", 5600, 6200],
  ] as [string, number, number][]).map(([text, startMs, endMs]) => ({ text, startMs, endMs }));
  project.timeline.tracks[0].clips.push({
    id: "clip_v1", assetId: "asset_v", startMs: 0, durationMs: 8000,
    label: "take", caption: { text: words.map((w) => w.text).join(" "), words },
  });
  project.timeline.tracks[1].clips.push({
    id: "clip_a1", startMs: 0, durationMs: 8000, gainDb: -3,
  });
  return project;
}

test("golden: Director plan diff summary for a fixed project", async () => {
  const prompt = "clean up the talking head, add captions and a warm grade and lofi music";
  const director = new Director({ now: () => "2026-01-01T00:00:00.000Z" });
  const plan = await director.plan(prompt, goldenProject());
  assert.ok(plan.diff, "golden Director plan must validate and produce a diff");
  const diff = plan.diff;
  checkGolden("director-plan",
    {
      case: "director-plan", schemaVersion: 1,
      inputs: `fixed talking-head project (9 words, 8s) + prompt "${prompt}" `
        + "via builtin brain, clock pinned to 2026-01-01T00:00:00.000Z",
      notes: "Plan id/createdAt/fingerprint are excluded on purpose (counter + "
        + "clock). What remains is exactly what a user reviews before approving: "
        + "steps, op counts/types, flagged steps, before/after stats, summaries.",
    },
    {},
    {
      data: {
        prompt,
        status: plan.status,
        brain: plan.brain,
        validation: {
          ok: plan.validation.ok,
          issues: plan.validation.issues.map((i) => ({
            severity: i.severity, code: i.code, stepId: i.stepId ?? null,
          })),
        },
        steps: plan.steps.map((s) => ({
          id: s.id,
          title: s.title,
          opCount: s.ops.length,
          opTypes: [...new Set(s.ops.map((o) => o.type))].sort(),
          confidence: s.confidence ?? null,
          needsReview: s.needsReview ?? false,
          deferred: Boolean(s.deferredReason),
          ...(s.id === "cleanup"
            ? { cuts: (s.params?.cuts as Json) ?? null, cutMs: (s.params?.cutMs as Json) ?? null }
            : {}),
        })),
        diff: {
          opsApplied: diff.opsApplied,
          summaries: diff.summaries,
          affectedIds: diff.affectedIds,
          flaggedSteps: diff.flaggedSteps,
          before: diff.before as unknown as Json,
          after: diff.after as unknown as Json,
          durationDeltaMs: diff.durationDeltaMs,
        },
      } as Json,
    });
});
