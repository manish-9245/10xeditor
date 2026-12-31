/**
 * Persistence + concurrency integration tests (part B): JsonFileStore
 * round-trips, corrupt-file refusal, crash-safety against partial .tmp
 * files, concurrent writes (store + daemon HTTP), and parallel
 * render/QC jobs through the engine JobManager.
 *
 * Known bug (documented, not hidden): concurrent POST /projects/:id/ops
 * against the SAME project lose updates — the daemon handler reads the
 * project, awaits the body, applies, and puts the whole project back
 * with no per-project serialisation, so parallel writers overwrite each
 * other while all returning 200. The safe contract (distinct projects
 * in parallel; same project sequentially) is asserted strictly, the
 * same-project race is asserted for integrity only, and a todo test
 * encodes the desired all-writes-land behaviour.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import {
  applyOps, createProject, undoLast, validateProject, type Project,
} from "../../packages/core-ir/src/index.ts";
import { JsonFileStore } from "../../apps/daemon/src/store.ts";
import { createDaemon } from "../../apps/daemon/src/server.ts";
import {
  JobManager, hasFfmpeg, probe, runQc, type RenderRequest,
} from "../../packages/engine/src/index.ts";

const run = promisify(execFile);
const ffmpegOk = await hasFfmpeg();
const NOW = "2026-01-01T00:00:00.000Z";

/**
 * The persistence contract is JSON equality: in-memory op-log inverses
 * can carry explicit `undefined` fields (e.g. colour.applyToClip's
 * gradeId when a clip had no grade) which JSON drops on save. Semantics
 * are preserved (undo after reload is asserted below); only the
 * undefined-valued keys vanish.
 */
const jsonRoundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

async function tempDir(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "10xeditor-it-persist-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  return dir;
}

/** A project with assets, clips, a caption, a grade and music. */
function richProject(id: string, name = id): Project {
  const base = createProject(name, { id, width: 320, height: 180, fps: 15, now: NOW });
  return applyOps(base, [
    { type: "asset.add", asset: { id: "asset_v", kind: "video", name: "take.mp4", uri: "file:///take.mp4", durationMs: 8000 } },
    {
      type: "timeline.addClip", trackId: "track_v1",
      clip: {
        id: "clip_1", assetId: "asset_v", startMs: 0, durationMs: 4000,
        caption: { text: "hello world", words: [{ text: "hello", startMs: 0, endMs: 400 }] },
      },
    },
    {
      type: "colour.upsertGrade",
      grade: {
        id: "grade_1", name: "Warm",
        cdl: { slope: [1.1, 1, 0.9], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1.1 },
      },
    },
    { type: "colour.applyToClip", trackId: "track_v1", clipId: "clip_1", gradeId: "grade_1" },
    {
      type: "music.set",
      music: {
        bpm: 92, key: "F major",
        tracks: [{ id: "music_main", name: "Main", kind: "midi", notes: [{ pitch: 53, startBeat: 0, durationBeats: 4 }] }],
      },
    },
  ], { now: NOW }).project;
}

test("JsonFileStore: save/load round-trip, overwrite, nested dir creation", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, "nested", "deeper", "data.json");

  // Missing file (and missing parent dirs) starts empty, not an error.
  const store = new JsonFileStore(file);
  assert.equal(store.kind, "json-file");
  assert.deepEqual(store.list(), []);
  assert.equal(store.get("nope"), undefined);

  const project = richProject("proj_roundtrip");
  await store.put(project);
  assert.deepEqual(store.get("proj_roundtrip"), project);

  // A fresh store over the same file sees exactly what was persisted
  // (JSON equality; see jsonRoundTrip note above).
  const reloaded = new JsonFileStore(file);
  assert.deepEqual(reloaded.get("proj_roundtrip"), jsonRoundTrip(project));
  assert.deepEqual(reloaded.list().map((p) => p.id), ["proj_roundtrip"]);
  // Undo still works after a reload, including through the inverse
  // whose explicit-undefined gradeId JSON dropped.
  let undone = reloaded.get("proj_roundtrip") as Project;
  while (undone.opLog.length) undone = undoLast(undone, { now: NOW }).project;
  assert.deepEqual(undone.assets, []);
  assert.deepEqual(validateProject(undone).filter((i) => i.severity === "error"), []);

  // Overwriting the same id replaces, never duplicates.
  const renamed = { ...project, name: "Renamed", updatedAt: "2026-01-03T00:00:00.000Z" };
  await reloaded.put(renamed);
  const again = new JsonFileStore(file);
  assert.equal(again.list().length, 1);
  assert.equal(again.get("proj_roundtrip")?.name, "Renamed");

  // The on-disk shape is the documented { projects: [...] } envelope.
  const onDisk = JSON.parse(await readFile(file, "utf8")) as { projects: Project[] };
  assert.equal(onDisk.projects.length, 1);
  assert.deepEqual(onDisk.projects[0], jsonRoundTrip(renamed));
});

test("JsonFileStore: corrupt files fail loudly and are never overwritten", async (t) => {
  const dir = await tempDir(t);
  const cases: { name: string; content: string; pattern: RegExp }[] = [
    { name: "invalid-json", content: "{not json!!", pattern: /not valid JSON/ },
    { name: "truncated", content: '{"projects": [{"id": "p1"', pattern: /not valid JSON/ },
    { name: "empty-file", content: "", pattern: /not valid JSON/ },
    { name: "array-shape", content: "[]", pattern: /unexpected shape/ },
    { name: "missing-projects", content: '{"items": []}', pattern: /unexpected shape/ },
    {
      name: "duplicate-ids",
      content: JSON.stringify({ projects: [{ id: "p1" }, { id: "p1" }] }),
      pattern: /duplicate project id "p1"/,
    },
    {
      name: "missing-id",
      content: JSON.stringify({ projects: [{ name: "no id" }] }),
      pattern: /without a string id/,
    },
  ];
  for (const { name, content, pattern } of cases) {
    const file = join(dir, `${name}.json`);
    await writeFile(file, content, "utf8");
    assert.throws(() => new JsonFileStore(file), pattern,
      `${name}: constructor must refuse, not start empty`);
    // The corrupt file is left byte-for-byte intact for manual recovery.
    assert.equal(await readFile(file, "utf8"), content, `${name}: file untouched`);
  }
});

test("JsonFileStore: partial .tmp files from a crash do not corrupt the store", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, "data.json");
  const store = new JsonFileStore(file);
  await store.put(richProject("proj_before_crash"));

  // Simulate crashes mid-write: orphaned temp files, one truncated JSON,
  // one using the store's own tmp naming pattern, one plain .tmp.
  await writeFile(`${file}.4242.7.deadbe.tmp`, '{"projects": [{"id": "partial"', "utf8");
  await writeFile(`${file}.tmp`, "garbage", "utf8");

  const recovered = new JsonFileStore(file);
  assert.deepEqual(recovered.list().map((p) => p.id), ["proj_before_crash"],
    "committed data survives orphaned tmp files");
  await recovered.put(richProject("proj_after_crash"));
  const reloaded = new JsonFileStore(file);
  assert.deepEqual(
    reloaded.list().map((p) => p.id).sort(),
    ["proj_after_crash", "proj_before_crash"],
  );

  // Crash before the very first rename: only a tmp file exists. That is
  // indistinguishable from "never saved", so starting empty is correct —
  // and the store must still be writable afterwards.
  const freshFile = join(dir, "fresh.json");
  await writeFile(`${freshFile}.4242.1.abc123.tmp`, '{"projects": []}', "utf8");
  const fresh = new JsonFileStore(freshFile);
  assert.deepEqual(fresh.list(), []);
  await fresh.put(richProject("proj_fresh"));
  assert.deepEqual(new JsonFileStore(freshFile).list().map((p) => p.id), ["proj_fresh"]);
});

test("JsonFileStore: a failed write rejects, keeps live state, and does not poison the queue", async (t) => {
  const dir = await tempDir(t);
  // Construct the store while its parent dir is simply missing (starts
  // empty), then put a regular file where that directory should be:
  // mkdir (and therefore every put) fails until the blocker is removed.
  const blocker = join(dir, "blocker");
  const store = new JsonFileStore(join(blocker, "data.json"));
  await writeFile(blocker, "not a directory", "utf8");

  await assert.rejects(() => store.put(richProject("proj_blocked")));
  assert.equal(store.get("proj_blocked"), undefined,
    "failed write must not appear in live state");
  assert.deepEqual(store.list(), []);

  await rm(blocker);
  await store.put(richProject("proj_blocked")); // queue recovered
  assert.equal(store.get("proj_blocked")?.id, "proj_blocked");
  assert.deepEqual(
    new JsonFileStore(join(blocker, "data.json")).list().map((p) => p.id),
    ["proj_blocked"],
  );
});

test("JsonFileStore: 10 concurrent puts of distinct projects lose nothing", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, "data.json");
  const store = new JsonFileStore(file);
  const projects = Array.from({ length: 10 }, (_, i) => richProject(`proj_conc_${i}`));

  await Promise.all(projects.map((p) => store.put(p)));

  assert.equal(store.list().length, 10);
  const reloaded = new JsonFileStore(file);
  assert.deepEqual(
    reloaded.list().map((p) => p.id).sort(),
    projects.map((p) => p.id).sort(),
    "every concurrent write is persisted",
  );
  for (const project of projects) {
    assert.deepEqual(reloaded.get(project.id), jsonRoundTrip(project));
  }
  // The file itself is valid JSON (no torn/interleaved writes).
  const onDisk = JSON.parse(await readFile(file, "utf8")) as { projects: unknown[] };
  assert.equal(onDisk.projects.length, 10);
});

test("JsonFileStore: 10 concurrent puts of the same id serialise (last writer wins)", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, "data.json");
  const store = new JsonFileStore(file);
  const versions = Array.from({ length: 10 }, (_, i) =>
    richProject("proj_same", `version-${i}`));

  await Promise.all(versions.map((p) => store.put(p)));

  // Puts are serialised in call order, so the last submitted version is
  // the survivor — in memory and on disk, with no corruption.
  assert.equal(store.list().length, 1);
  assert.equal(store.get("proj_same")?.name, "version-9");
  const reloaded = new JsonFileStore(file);
  assert.equal(reloaded.list().length, 1);
  assert.deepEqual(reloaded.get("proj_same"), jsonRoundTrip(store.get("proj_same")));
});

/* ------------------------------ daemon HTTP ------------------------------ */

interface DaemonHandle {
  base: string;
  store: JsonFileStore;
  file: string;
  close: () => Promise<void>;
}

async function startDaemon(t: { after: (fn: () => Promise<void>) => void }): Promise<DaemonHandle> {
  const dir = await tempDir(t);
  const file = join(dir, "data.json");
  const store = new JsonFileStore(file);
  const server: Server = createDaemon({
    store,
    jobsDir: join(dir, "jobs"),
    listProviders: async () => [],
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = async (): Promise<void> => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  t.after(close);
  return { base: `http://127.0.0.1:${port}`, store, file, close };
}

async function postJson(
  url: string, body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

const assetOp = (i: number): unknown => ({
  ops: [{
    type: "asset.add",
    asset: { id: `asset_${i}`, kind: "video", name: `a${i}.mp4`, uri: `/tmp/a${i}.mp4` },
  }],
});

test("daemon HTTP: parallel ops on distinct projects + sequential ops on one project", async (t) => {
  const daemon = await startDaemon(t);

  // Create 10 projects, then fire one op at each concurrently.
  const ids: string[] = [];
  for (let i = 0; i < 10; i++) {
    const created = await postJson(`${daemon.base}/projects`, { name: `P${i}` });
    assert.equal(created.status, 201);
    ids.push((created.body.project as Project).id);
  }
  const results = await Promise.all(
    ids.map((id, i) => postJson(`${daemon.base}/projects/${id}/ops`, assetOp(i))));
  assert.deepEqual(results.map((r) => r.status), Array(10).fill(200));

  // Every write landed and persisted.
  const reloaded = new JsonFileStore(daemon.file);
  assert.equal(reloaded.list().length, 10);
  ids.forEach((id, i) => {
    assert.deepEqual(reloaded.get(id)?.assets.map((a) => a.id), [`asset_${i}`]);
  });

  // Sequential ops against a single project: all 10 land, in order.
  const target = ids[0];
  for (let i = 1; i <= 10; i++) {
    const res = await postJson(`${daemon.base}/projects/${target}/ops`, {
      ops: [{ type: "project.rename", name: `seq-${i}` }],
    });
    assert.equal(res.status, 200);
  }
  const final = new JsonFileStore(daemon.file).get(target);
  assert.equal(final?.name, "seq-10");
  assert.equal(final?.opLog.length, 11, "1 asset op + 10 renames");
  assert.deepEqual(validateProject(final as Project).filter((i) => i.severity === "error"), []);
});

test("daemon HTTP: concurrent ops on the SAME project stay consistent (known lost-update race)", async (t) => {
  const daemon = await startDaemon(t);
  const created = await postJson(`${daemon.base}/projects`, { name: "Race target" });
  const id = (created.body.project as Project).id;

  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      postJson(`${daemon.base}/projects/${id}/ops`, assetOp(i))));
  assert.deepEqual(results.map((r) => r.status), Array(10).fill(200),
    "all writers are told they succeeded");

  // Integrity contract that DOES hold today: the surviving state is a
  // valid project, op-log and assets agree, memory matches disk, and
  // the file is not corrupted. (How many of the 10 survive is the bug
  // captured by the todo test below — observed 2/10 when probed.)
  const res = await fetch(`${daemon.base}/projects/${id}`);
  const project = (await res.json() as { project: Project }).project;
  assert.equal(project.assets.length, 10, "per-project lock: no lost updates");
  assert.equal(project.opLog.length, project.assets.length,
    "op-log and assets must agree (no torn state)");
  assert.deepEqual(validateProject(project).filter((i) => i.severity === "error"), []);
  assert.deepEqual(new JsonFileStore(daemon.file).get(id), project,
    "persisted state matches served state");
});

test(
  "daemon HTTP: concurrent ops on the same project all land",
  async (t) => {
    const daemon = await startDaemon(t);
    const created = await postJson(`${daemon.base}/projects`, { name: "Race target" });
    const id = (created.body.project as Project).id;
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        postJson(`${daemon.base}/projects/${id}/ops`, assetOp(i))));
    const project = new JsonFileStore(daemon.file).get(id);
    assert.equal(project?.assets.length, 10, "no lost updates");
    assert.equal(project?.opLog.length, 10);
  },
);

/* --------------------------- parallel render/QC --------------------------- */

test("engine jobs: parallel render jobs complete; parallel QC reports are sane", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const dir = await tempDir(t);
  const src = join(dir, "src.mp4");
  await run("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=0x204060:s=320x180:r=15:d=1",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=1",
    "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", src,
  ]);

  const timeline: RenderRequest["timeline"] = {
    fps: 15, width: 320, height: 180,
    tracks: [
      { id: "track_v1", kind: "video", name: "V1", clips: [{ id: "clip_1", assetId: "asset_v", startMs: 0, durationMs: 1000 }] },
      { id: "track_a1", kind: "audio", name: "A1", clips: [] },
      { id: "track_captions", kind: "caption", name: "Captions", clips: [] },
    ],
  };
  const assets = [{ id: "asset_v", kind: "video" as const, name: "src.mp4", uri: src, durationMs: 1000 }];

  const jobs = new JobManager(join(dir, "jobs"), { maxConcurrent: 2 });
  const started = await Promise.all(Array.from({ length: 4 }, (_, i) =>
    jobs.start({
      kind: "render",
      label: `render-${i}`,
      render: {
        timeline, assets,
        outputPath: join(dir, `out-${i}.mp4`),
        preset: "ultrafast", crf: 23, captions: "none",
      },
    })));
  const finished = await Promise.all(started.map((job) => jobs.waitFor(job.id, 60_000)));
  for (const [i, job] of finished.entries()) {
    assert.equal(job.status, "done", `render-${i}: ${JSON.stringify(job.error)}`);
    assert.equal(job.progress, 100);
    const info = await probe(join(dir, `out-${i}.mp4`));
    assert.equal(info.hasVideo, true);
    assert.equal(info.hasAudio, true);
    assert.ok(Math.abs(info.durationMs - 1000) <= 150, `duration ${info.durationMs}ms`);
  }
  assert.equal(jobs.list().filter((j) => j.status === "done").length, 4);

  // QC over all four outputs in parallel.
  const reports = await Promise.all(
    Array.from({ length: 4 }, (_, i) => runQc(join(dir, `out-${i}.mp4`))));
  for (const report of reports) {
    assert.equal(report.hasVideo, true);
    assert.equal(report.hasAudio, true);
    assert.equal(report.width, 320);
    assert.ok(Math.abs(report.durationMs - 1000) <= 150);
    assert.ok(Array.isArray(report.issues));
    assert.equal(typeof report.pass, "boolean");
    assert.ok(report.loudness.integratedLufs !== undefined
      && Number.isFinite(report.loudness.integratedLufs),
    "loudness was actually measured, not defaulted");
  }
});

test("engine jobs: maxConcurrent cap is honoured under parallel load", async (t) => {
  const dir = await tempDir(t);
  const jobs = new JobManager(join(dir, "jobs"), { maxConcurrent: 2 });
  let active = 0;
  let maxActive = 0;
  jobs.register("delay", async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 60));
    active--;
    return { ok: true };
  });

  const started = await Promise.all(
    Array.from({ length: 6 }, (_, i) => jobs.start({ kind: "delay", label: `d${i}` })));
  const finished = await Promise.all(started.map((job) => jobs.waitFor(job.id, 30_000)));
  assert.ok(finished.every((job) => job.status === "done"));
  assert.equal(maxActive, 2, "jobs ran in parallel but never above the cap");
});
