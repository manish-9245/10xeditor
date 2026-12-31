/**
 * Property tests (part B): seeded random op sequences against core-ir
 * (apply -> undo-all restores the original; reapply is deterministic),
 * validator fuzz-lite over mutated JSON, and the caption CPS invariant
 * over random word timings. All randomness is seeded (mulberry32) so
 * failures reproduce exactly from the seed printed in the assertion.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  applyOps, assertValidProject, createProject, undoLast, validateColour,
  validateProject, OpError, ValidationError,
  type Clip, type Op, type Project,
} from "../../packages/core-ir/src/index.ts";
import {
  captionCps, getCaptionProfile, parseSrt, segmentWordsIntoCues,
  serializeSrt, validateCaptionCues, type Cue,
} from "../../packages/captions/src/index.ts";

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-02T00:00:00.000Z";

/** Deterministic seeded RNG (mulberry32). */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (r: () => number, lo: number, hi: number): number =>
  lo + Math.floor(r() * (hi - lo + 1));
const pick = <T>(r: () => number, items: readonly T[]): T =>
  items[Math.floor(r() * items.length)];

/** Canonical hash of a project excluding its op-log. */
function projectHash(project: Project): string {
  const { opLog: _opLog, ...rest } = project;
  return createHash("sha256").update(JSON.stringify(rest)).digest("hex");
}
function withoutOpLog(project: Project): unknown {
  const { opLog: _opLog, ...rest } = structuredClone(project);
  return rest;
}

/**
 * Base project for op generation: one asset, clips in 2s slots on the
 * video/caption tracks, one grade, and a music bed. Generated ops keep
 * clips slot-aligned so sequences are valid by construction (no overlaps,
 * no dangling refs) — a throw therefore means a real core-ir bug.
 */
function baseProject(): Project {
  const base = createProject("Property base", { id: "proj_prop", width: 320, height: 180, fps: 15, now: T0 });
  return applyOps(base, [
    { type: "asset.add", asset: { id: "asset_src", kind: "video", name: "src.mp4", uri: "file:///src.mp4", durationMs: 60_000 } },
    { type: "timeline.addClip", trackId: "track_v1", clip: { id: "clip_seed_0", assetId: "asset_src", startMs: 0, durationMs: 1500 } },
    { type: "timeline.addClip", trackId: "track_v1", clip: { id: "clip_seed_1", assetId: "asset_src", startMs: 4000, durationMs: 1500 } },
    {
      type: "timeline.addClip", trackId: "track_captions",
      clip: { id: "cap_seed_0", startMs: 2000, durationMs: 1500, caption: { text: "seed caption" } },
    },
    {
      type: "colour.upsertGrade",
      grade: {
        id: "grade_seed", name: "Seed grade",
        cdl: { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1 },
      },
    },
    {
      type: "music.set",
      music: {
        bpm: 100, key: "C major",
        tracks: [{
          id: "music_main", name: "Main", kind: "midi",
          notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 90 }],
        }],
      },
    },
  ], { now: T0 }).project;
}

const SLOT_MS = 2000;
const SLOTS = 6;
const WORDS = ["hello", "world", "caption", "story", "light", "sound", "frame", "dream", "music", "colour"];

/** Generate + apply `count` random valid ops; returns final project + ops. */
function runSequence(seed: number, count: number): { base: Project; final: Project; ops: Op[] } {
  const r = rng(seed);
  const base = baseProject();
  let project = base;
  const ops: Op[] = [];
  let counter = 0;
  const freshId = (prefix: string): string => `${prefix}_${seed}_${counter++}`;

  const trackOf = (kind: "video" | "caption") =>
    project.timeline.tracks.find((t) => t.kind === kind) as Project["timeline"]["tracks"][number];
  const freeSlots = (kind: "video" | "caption"): number[] => {
    const used = new Set(trackOf(kind).clips.map((c) => Math.round(c.startMs / SLOT_MS)));
    return Array.from({ length: SLOTS }, (_, i) => i).filter((i) => !used.has(i));
  };
  const allClips = (): { trackId: string; kind: string; clip: Clip }[] =>
    project.timeline.tracks.flatMap((t) => t.clips.map((clip) => ({ trackId: t.id, kind: t.kind, clip })));

  for (let step = 0; step < count; step++) {
    const choices: (() => Op)[] = [];
    const videoFree = freeSlots("video");
    const captionFree = freeSlots("caption");
    const clips = allClips();
    const videoClips = clips.filter((c) => c.kind === "video");

    if (videoFree.length) choices.push(() => ({
      type: "timeline.addClip", trackId: "track_v1",
      clip: {
        id: freshId("clip"), assetId: "asset_src",
        startMs: pick(r, videoFree) * SLOT_MS, durationMs: int(r, 800, 1900),
      },
    }));
    if (captionFree.length) choices.push(() => ({
      type: "timeline.addClip", trackId: "track_captions",
      clip: {
        id: freshId("cap"), startMs: pick(r, captionFree) * SLOT_MS,
        durationMs: int(r, 800, 1900),
        caption: { text: `${pick(r, WORDS)} ${pick(r, WORDS)}` },
      },
    }));
    if (clips.length > 1) choices.push(() => {
      const target = pick(r, clips);
      return { type: "timeline.removeClip", trackId: target.trackId, clipId: target.clip.id };
    });
    if (clips.length) {
      choices.push(() => {
        const target = pick(r, clips);
        const maxKeyframeAt = Math.max(0, ...(target.clip.keyframes ?? []).map((k) => k.atMs));
        return {
          type: "timeline.trimClip", trackId: target.trackId, clipId: target.clip.id,
          durationMs: int(r, Math.max(400, maxKeyframeAt), 1900),
          inMs: r() < 0.3 ? null : int(r, 0, 500),
        };
      });
      choices.push(() => {
        const target = pick(r, clips);
        const text = `${pick(r, WORDS)} ${pick(r, WORDS)} ${pick(r, WORDS)}`;
        const words = r() < 0.5
          ? [
            { text: text.split(" ")[0], startMs: 0, endMs: 300 },
            { text: text.split(" ")[1], startMs: 350, endMs: 650 },
          ]
          : undefined;
        return {
          type: "timeline.setCaption", trackId: target.trackId,
          clipId: target.clip.id, text, ...(words ? { words } : {}),
        };
      });
      choices.push(() => {
        const target = pick(r, clips);
        return {
          type: "timeline.addKeyframe", trackId: target.trackId, clipId: target.clip.id,
          keyframe: {
            atMs: int(r, 0, Math.max(0, target.clip.durationMs - 100)),
            property: pick(r, ["opacity", "reframe.focalX", "scale"]),
            value: Math.round(r() * 100) / 100,
          },
        };
      });
    }
    const withKeyframes = clips.filter((c) => (c.clip.keyframes?.length ?? 0) > 0);
    if (withKeyframes.length) choices.push(() => {
      const target = pick(r, withKeyframes);
      return {
        type: "timeline.removeKeyframe", trackId: target.trackId, clipId: target.clip.id,
        index: int(r, 0, (target.clip.keyframes?.length ?? 1) - 1),
      };
    });
    const movable = clips.filter((c) =>
      freeSlots(c.kind === "caption" ? "caption" : "video").length > 0);
    if (movable.length) choices.push(() => {
      const target = pick(r, movable);
      const free = freeSlots(target.kind === "caption" ? "caption" : "video");
      return {
        type: "timeline.moveClip", trackId: target.trackId, clipId: target.clip.id,
        startMs: pick(r, free) * SLOT_MS,
      };
    });
    const captionedVideo = videoClips.filter((c) => c.clip.caption);
    if (captionedVideo.length) choices.push(() => {
      const target = pick(r, captionedVideo);
      return { type: "timeline.clearCaption", trackId: target.trackId, clipId: target.clip.id };
    });

    // Grades: upsert new/modify, apply to a clip, remove when unreferenced.
    choices.push(() => {
      const existing = project.colourGrades;
      const modify = existing.length > 0 && r() < 0.5;
      const id = modify ? pick(r, existing).id : freshId("grade");
      const slope = (): [number, number, number] =>
        [0.5 + r(), 0.5 + r(), 0.5 + r()] as [number, number, number];
      return {
        type: "colour.upsertGrade",
        grade: {
          id, name: `Grade ${id}`,
          cdl: { slope: slope(), offset: [0, 0, 0], power: [1, 1, 1], saturation: Math.round(r() * 200) / 100 },
        },
      };
    });
    if (videoClips.length && project.colourGrades.length) choices.push(() => {
      const target = pick(r, videoClips);
      return {
        type: "colour.applyToClip", trackId: target.trackId, clipId: target.clip.id,
        gradeId: r() < 0.25 ? null : pick(r, project.colourGrades).id,
      };
    });
    const referencedGrades = new Set(clips.map((c) => c.clip.gradeId).filter(Boolean));
    const removableGrades = project.colourGrades.filter((g) => !referencedGrades.has(g.id));
    if (removableGrades.length) choices.push(() => ({
      type: "colour.removeGrade", gradeId: pick(r, removableGrades).id,
    }));

    // Assets (generated ones are never referenced, so removal is safe).
    choices.push(() => {
      const id = freshId("asset");
      return {
        type: "asset.add",
        asset: { id, kind: "audio" as const, name: `${id}.wav`, uri: `file:///${id}.wav`, durationMs: 1000 },
      };
    });
    const removableAssets = project.assets.filter((a) => a.id !== "asset_src");
    if (removableAssets.length) choices.push(() => ({
      type: "asset.remove", assetId: pick(r, removableAssets).id,
    }));

    // Music + rename.
    choices.push(() => ({
      type: "music.addNote", trackId: "music_main",
      note: {
        pitch: int(r, 36, 84), startBeat: int(r, 0, 16),
        durationBeats: pick(r, [0.5, 1, 2]), velocity: int(r, 40, 120),
      },
    }));
    const noteCount = project.music?.tracks[0]?.notes.length ?? 0;
    if (noteCount > 1) choices.push(() => ({
      type: "music.removeNote", trackId: "music_main", index: int(r, 0, noteCount - 1),
    }));
    choices.push(() => ({ type: "music.setTempo", bpm: int(r, 60, 160) }));
    choices.push(() => ({ type: "project.rename", name: `Renamed ${seed}-${step}` }));

    const op = pick(r, choices)();
    try {
      project = applyOps(project, [op], { actor: "property-test", now: T1 }).project;
    } catch (e) {
      assert.fail(`seed ${seed} step ${step}: generated op ${JSON.stringify(op)} threw: ${String(e)}`);
    }
    ops.push(op);
    const errors = validateProject(project).filter((i) => i.severity === "error");
    assert.deepEqual(errors, [], `seed ${seed} step ${step} left project invalid`);
  }
  return { base, final: project, ops };
}

test("op-log property: undo-all restores the original project (seeded sequences)", () => {
  for (const seed of [1, 2, 3, 7, 42, 99, 1234, 2026, 555, 31337, 8, 21]) {
    const { base, final, ops } = runSequence(seed, 48);
    assert.equal(final.opLog.length, base.opLog.length + ops.length, `seed ${seed}`);

    let project = final;
    for (let i = 0; i < ops.length; i++) {
      project = undoLast(project, { now: T0 }).project;
    }
    assert.equal(project.opLog.length, base.opLog.length, `seed ${seed}: op-log rewound`);
    assert.equal(projectHash(project), projectHash(base),
      `seed ${seed}: hash after undo-all must equal the original`);
    assert.deepEqual(withoutOpLog(project), withoutOpLog(base),
      `seed ${seed}: deep-equal (excluding opLog) after undo-all`);
  }
});

test("op-log property: reapplying a recorded sequence is deterministic", () => {
  for (const seed of [5, 42, 777]) {
    const { base, final, ops } = runSequence(seed, 40);
    // Same seed regenerates the identical op sequence.
    const again = runSequence(seed, 40);
    assert.deepEqual(again.ops, ops, `seed ${seed}: generation is deterministic`);
    assert.deepEqual(again.final, final, `seed ${seed}: final project is deterministic`);
    // Replaying the recorded ops as one batch on a fresh base lands on
    // exactly the same project, op-log records included (fixed clock).
    const replayed = applyOps(structuredClone(base), structuredClone(ops),
      { actor: "property-test", now: T1 }).project;
    assert.deepEqual(replayed, final, `seed ${seed}: batch replay equals stepwise apply`);
    assert.equal(projectHash(replayed), projectHash(final));
  }
});

test("applyOps atomicity: a failing op in a batch leaves the original untouched", () => {
  const base = baseProject();
  const snapshot = structuredClone(base);
  const valid: Op = { type: "project.rename", name: "Should not stick" };

  assert.throws(
    () => applyOps(base, [valid, {
      type: "timeline.addClip", trackId: "track_missing",
      clip: { id: "clip_x", startMs: 0, durationMs: 1000 },
    }], { now: T1 }),
    (e: unknown) => e instanceof OpError,
  );
  assert.deepEqual(base, snapshot, "unknown-track batch must not mutate the input");

  // An op that would make the project invalid (overlapping picture clip)
  // is likewise rejected atomically.
  assert.throws(
    () => applyOps(base, [valid, {
      type: "timeline.addClip", trackId: "track_v1",
      clip: { id: "clip_overlap", assetId: "asset_src", startMs: 500, durationMs: 1500 },
    }], { now: T1 }),
    (e: unknown) => e instanceof OpError && e.code === "validation_failed",
  );
  assert.deepEqual(base, snapshot, "invalid-result batch must not mutate the input");
});

test("validator fuzz-lite: never throws on random mutated JSON (~500 cases)", () => {
  const rich = runSequence(42, 24).final;
  const junk: unknown[] = [
    null, true, false, 0, -1, 1e9, 0.5, "", "x", "track_v1", [], [null], {},
    { id: 7 }, ["nested", { deep: [1, 2] }], undefined,
  ];

  // Collect every (parent, key) slot in a JSON tree.
  const slots = (root: unknown): { parent: Record<string, unknown> | unknown[]; key: string | number }[] => {
    const out: { parent: Record<string, unknown> | unknown[]; key: string | number }[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach((value, i) => { out.push({ parent: node, key: i }); walk(value); });
      } else if (node && typeof node === "object") {
        for (const [key, value] of Object.entries(node)) {
          out.push({ parent: node as Record<string, unknown>, key });
          walk(value);
        }
      }
    };
    walk(root);
    return out;
  };

  const r = rng(0xc0ffee);
  let withErrors = 0;
  for (let i = 0; i < 500; i++) {
    const mutated = JSON.parse(JSON.stringify(rich)) as Record<string, unknown>;
    const mutations = int(r, 1, 4);
    for (let m = 0; m < mutations; m++) {
      const all = slots(mutated);
      if (!all.length) break;
      const slot = pick(r, all);
      const action = r();
      if (action < 0.45) {
        // Replace with junk.
        (slot.parent as Record<string | number, unknown>)[slot.key] = structuredClone(pick(r, junk));
      } else if (action < 0.7 && !Array.isArray(slot.parent)) {
        delete (slot.parent as Record<string, unknown>)[slot.key as string];
      } else if (action < 0.85 && Array.isArray(slot.parent)) {
        // Duplicate an element (duplicate-id pressure).
        slot.parent.splice(slot.key as number, 0,
          structuredClone(slot.parent[slot.key as number]));
      } else if (Array.isArray(slot.parent)) {
        slot.parent.splice(slot.key as number, 1);
      } else {
        (slot.parent as Record<string, unknown>)[slot.key as string] = int(r, -1000, 1000);
      }
    }

    let issues: ReturnType<typeof validateProject> | undefined;
    assert.doesNotThrow(() => {
      issues = validateProject(mutated as unknown as Project);
    }, `case ${i}: validateProject threw on ${JSON.stringify(mutated).slice(0, 200)}`);
    assert.ok(Array.isArray(issues));
    for (const issue of issues ?? []) {
      assert.ok(issue.severity === "error" || issue.severity === "warning");
      assert.equal(typeof issue.code, "string");
      assert.equal(typeof issue.path, "string");
      assert.equal(typeof issue.message, "string");
    }
    if ((issues ?? []).some((issue) => issue.severity === "error")) withErrors++;

    // assertValidProject may only ever throw ValidationError.
    try {
      assertValidProject(mutated as unknown as Project);
    } catch (e) {
      assert.ok(e instanceof ValidationError, `case ${i}: wrong error type ${String(e)}`);
    }
    // validateColour is equally defensive on the mutated grade slot.
    const grades = (mutated as { colourGrades?: unknown }).colourGrades;
    if (Array.isArray(grades) && grades.length) {
      assert.doesNotThrow(() => validateColour(grades[0] as never));
    }
  }
  assert.ok(withErrors > 250,
    `mutations should mostly be caught as errors (got ${withErrors}/500)`);

  // Top-level junk of every shape.
  for (const value of [null, undefined, 42, "project", [], {}, { timeline: null }, { opLog: "x" }]) {
    const issues = validateProject(value as unknown as Project);
    assert.ok(issues.some((i) => i.severity === "error"),
      `${JSON.stringify(value)} must report errors, not pass`);
  }
});

test("caption CPS invariant on random word timings", () => {
  const profile = getCaptionProfile("broadcast");
  for (const seed of [1, 2, 3, 42, 99, 7, 123, 2026, 555, 31337]) {
    const r = rng(seed);
    // Readable speech: 300-520ms words, small gaps, a breath every ~12.
    const words: { text: string; startMs: number; endMs: number }[] = [];
    let at = 0;
    for (let i = 0; i < 80; i++) {
      const duration = int(r, 300, 520);
      words.push({ text: pick(r, WORDS), startMs: at, endMs: at + duration });
      at += duration + int(r, 40, 200);
      if (i % 12 === 11) at += 600;
    }
    const cues = segmentWordsIntoCues(words);
    assert.ok(cues.length > 1, `seed ${seed}: segmented into cues`);

    let previousEnd = -Infinity;
    for (const cue of cues) {
      assert.ok(cue.endMs > cue.startMs, `seed ${seed}: positive cue duration`);
      assert.ok(cue.startMs >= previousEnd,
        `seed ${seed}: cues sorted and non-overlapping`);
      previousEnd = cue.endMs;
      const cps = captionCps(cue.text, cue.endMs - cue.startMs);
      const manual = cue.text.replace(/\n/g, " ").length / ((cue.endMs - cue.startMs) / 1000);
      assert.ok(Math.abs(cps - manual) < 1e-9, "captionCps matches manual CPS");
      assert.ok(cps <= profile.maxCps,
        `seed ${seed}: cue "${cue.text}" at ${cps.toFixed(1)} CPS exceeds ${profile.maxCps}`);
    }
    // No words are lost or reordered by segmentation.
    const cueWords = cues.flatMap((c) => c.text.replace(/\n/g, " ").split(/\s+/).filter(Boolean));
    assert.deepEqual(cueWords, words.map((w) => w.text), `seed ${seed}: words preserved`);
    const check = validateCaptionCues(cues);
    assert.equal(check.ok, true, `seed ${seed}: ${JSON.stringify(check.issues)}`);
    assert.ok(check.maxCps <= profile.maxCps);
  }

  // Dense/unreadable timings: the validator's CPS verdict must agree with
  // the manual calculation (no silent pass, no false alarm).
  const r = rng(9);
  for (let i = 0; i < 100; i++) {
    const chars = int(r, 5, 90);
    const durationMs = int(r, 300, 4000);
    const cue: Cue = { text: "x".repeat(chars), startMs: 0, endMs: durationMs };
    const manualCps = chars / (durationMs / 1000);
    const codes = validateCaptionCues([cue]).issues.map((issue) => issue.code);
    assert.equal(codes.includes("cps_too_high"), manualCps > profile.maxCps,
      `chars=${chars} duration=${durationMs} manualCps=${manualCps.toFixed(1)}`);
  }
});

test("SRT round-trip property on random cue lists", () => {
  for (const seed of [11, 22, 33]) {
    const r = rng(seed);
    const cues: Cue[] = [];
    let at = int(r, 0, 500);
    for (let i = 0; i < 25; i++) {
      const duration = int(r, 800, 4000);
      cues.push({
        startMs: at, endMs: at + duration,
        text: `${pick(r, WORDS)} ${pick(r, WORDS)} ${i}`,
      });
      at += duration + int(r, 100, 1500);
    }
    assert.deepEqual(parseSrt(serializeSrt(cues)), cues, `seed ${seed}`);
  }
});
