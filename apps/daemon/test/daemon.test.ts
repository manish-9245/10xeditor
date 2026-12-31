import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDaemon } from "../src/server.ts";
import { JsonFileStore } from "../src/store.ts";
import { parsePort } from "../src/http.ts";
import { createEngineContext, handleEngineRoute } from "../src/engine-routes.ts";

let server: Server;
let base: string;
let projectId: string;

before(async () => {
  server = createDaemon({
    jobTickMs: 5,
    jobsDir: await mkdtemp(join(tmpdir(), "tenx-daemon-jobs-")),
    listProviders: async () => [{
      id: "ollama", name: "Ollama", kind: "local-model" as const,
      capabilities: ["director" as const], available: true,
      detail: "fake", badges: { privacy: "local" as const, cost: "free" as const, latency: "low" as const },
      models: ["llama3.1"],
    }],
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function json(path: string, init?: RequestInit): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  return { status: res.status, body: await res.json(), headers: res.headers };
}

test("health + security headers", async () => {
  const { status, body, headers } = await json("/health");
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(headers.get("x-content-type-options"), "nosniff");
  assert.equal(headers.get("x-frame-options"), "DENY");
});

test("project lifecycle: create, apply ops with diff, undo, invalid op is atomic", async () => {
  const created = await json("/projects", { method: "POST", body: JSON.stringify({ name: "Test cut" }) });
  assert.equal(created.status, 201);
  projectId = created.body.project.id;

  const applied = await json(`/projects/${projectId}/ops`, {
    method: "POST",
    body: JSON.stringify({
      actor: "claude-code",
      ops: [{
        type: "timeline.addClip", trackId: "track_captions",
        clip: { id: "cap_1", startMs: 0, durationMs: 2000, caption: { text: "Hello" } },
      }],
    }),
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.diff.opsApplied, 1);
  assert.match(applied.body.diff.summaries[0], /cap_1|Added clip/);
  assert.equal(applied.body.project.opLog[0].actor, "claude-code");

  const invalid = await json(`/projects/${projectId}/ops`, {
    method: "POST",
    body: JSON.stringify({ ops: [{ type: "timeline.removeClip", trackId: "track_v1", clipId: "missing" }] }),
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, "clip_not_found");

  const fetched = await json(`/projects/${projectId}`);
  assert.equal(fetched.body.project.opLog.length, 1, "failed op must not be logged");

  const undone = await json(`/projects/${projectId}/undo`, { method: "POST", body: "{}" });
  assert.equal(undone.status, 200);
  assert.equal(undone.body.project.opLog.length, 0);

  const list = await json("/projects");
  assert.equal(list.body.projects.length, 1);
  assert.equal(list.body.projects[0].name, "Test cut");

  assert.equal((await json("/projects/nope")).status, 404);
});

test("providers endpoint ranks by capability", async () => {
  const { status, body } = await json("/providers?capability=director");
  assert.equal(status, 200);
  assert.equal(body.ranked[0].providerId, "ollama");
  assert.equal((await json("/providers?capability=bogus")).status, 400);
});

test("packs endpoint serves builtin packs", async () => {
  const { status, body } = await json("/packs");
  assert.equal(status, 200);
  assert.equal(body.packs.length, 4);
});

test("jobs: one manager for POST /jobs, list, poll, cancel and resume", async () => {
  const created = await json("/jobs", {
    method: "POST",
    body: JSON.stringify({ kind: "qc", projectId }),
  });
  assert.equal(created.status, 202);
  const jobId = created.body.job.id;
  let job = created.body.job;
  for (let i = 0; i < 50 && job.status !== "done"; i++) {
    await new Promise((r) => setTimeout(r, 10));
    job = (await json(`/jobs/${jobId}`)).body.job;
  }
  assert.equal(job.status, "done");
  assert.equal(job.progress, 100);
  assert.equal(job.result.stub, true);

  // Jobs created via POST /jobs are visible in GET /jobs (same manager).
  const list = await json("/jobs");
  assert.equal(list.status, 200);
  assert.ok(list.body.jobs.some((j: any) => j.id === jobId));

  // Cancel/resume routes operate on the same records.
  const cancelled = await json(`/jobs/${jobId}/cancel`, { method: "POST", body: "{}" });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.job.id, jobId);
  const resumed = await json(`/jobs/${jobId}/resume`, { method: "POST", body: "{}" });
  assert.equal(resumed.status, 409, "a done job is not resumable");

  assert.equal((await json("/jobs/nope")).status, 404);
  assert.equal((await json("/jobs", { method: "POST", body: JSON.stringify({ kind: "explode" }) })).status, 400);
  // Render jobs need a real output path; there is no stub render anymore.
  const render = await json("/jobs", {
    method: "POST",
    body: JSON.stringify({ kind: "render", projectId }),
  });
  assert.equal(render.status, 400);
  assert.equal(render.body.error.code, "invalid_job");
  assert.match(render.body.error.message, /outputPath/);
});

test("CORS reflects localhost origins only", async () => {
  const local = await fetch(`${base}/health`, { headers: { origin: "http://localhost:5173" } });
  assert.equal(local.headers.get("access-control-allow-origin"), "http://localhost:5173");
  const evil = await fetch(`${base}/health`, { headers: { origin: "https://evil.example" } });
  assert.equal(evil.headers.get("access-control-allow-origin"), null);
  const preflight = await fetch(`${base}/projects`, {
    method: "OPTIONS",
    headers: { origin: "http://127.0.0.1:5173", "access-control-request-method": "POST" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "http://127.0.0.1:5173");
});

test("token auth guards everything except health", async () => {
  const guarded = createDaemon({ token: "s3cret-test", jobTickMs: 5 });
  await new Promise<void>((resolve) => guarded.listen(0, "127.0.0.1", resolve));
  const guardedBase = `http://127.0.0.1:${(guarded.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${guardedBase}/health`)).status, 200);
    assert.equal((await fetch(`${guardedBase}/projects`)).status, 401);
    const ok = await fetch(`${guardedBase}/projects`, { headers: { authorization: "Bearer s3cret-test" } });
    assert.equal(ok.status, 200);
  } finally {
    await new Promise<void>((resolve) => guarded.close(() => resolve()));
  }
});

test("ingest routes: status, rights gate, private URL refused, link reference", async () => {
  const status = await json("/ingest/status");
  assert.equal(status.status, 200);
  assert.equal(typeof status.body.ytDlp.available, "boolean");

  const noRights = await json("/ingest/youtube", {
    method: "POST",
    body: JSON.stringify({ url: "https://www.youtube.com/watch?v=x", mode: "audio" }),
  });
  assert.equal(noRights.status, 400);
  assert.match(noRights.body.error.message, /rights/i);

  const priv = await json("/ingest/url", {
    method: "POST",
    body: JSON.stringify({
      url: "https://169.254.169.254/latest/meta-data",
      rights: { rightsBasis: "own-content", rightsConfirmed: true },
    }),
  });
  assert.equal(priv.status, 400);

  const link = await json("/ingest/link", {
    method: "POST",
    body: JSON.stringify({
      url: "https://example.com/look.cube",
      rights: { rightsBasis: "creative-commons", licenceNote: "CC0", rightsConfirmed: true },
    }),
  });
  assert.equal(link.status, 200);
  assert.equal(link.body.reference.kind, "lut");
  assert.equal(link.body.reference.studio, "colour");
  assert.equal(link.body.reference.provenance.licenceNote, "CC0");
});

test("null/non-object JSON bodies are 400, never 500", async () => {
  for (const [path, body] of [
    ["/projects", "null"],
    ["/projects", "[1,2]"],
    ["/director/plan", "null"],
    ["/director/approve", "null"],
    ["/director/qc", "\"x\""],
    ["/jobs", "null"],
    [`/projects/${projectId}/ops`, "null"],
  ] as const) {
    const res = await json(path, { method: "POST", body });
    assert.equal(res.status, 400, `${path} ${body}: ${JSON.stringify(res.body)}`);
  }
});

test("malformed nested ops are 400 invalid_op, not 500", async () => {
  const res = await json(`/projects/${projectId}/ops`, {
    method: "POST",
    body: JSON.stringify({ ops: [{ type: "photo.set", photo: { width: 10, height: 10, layers: "x" } }] }),
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "invalid_op");
  const res2 = await json(`/projects/${projectId}/ops`, {
    method: "POST",
    body: JSON.stringify({ ops: [{ type: "music.set", music: { bpm: 90, tracks: [null] } }] }),
  });
  assert.equal(res2.status, 400);
  assert.equal(res2.body.error.code, "invalid_op");
});

test("project creation rejects invalid dimensions/fps and stores nothing", async () => {
  const beforeCount = (await json("/projects")).body.projects.length;
  for (const body of [{ width: 0 }, { width: -5 }, { height: 0 }, { fps: 0 }, { fps: 241 }, { width: "1920" }]) {
    const res = await json("/projects", { method: "POST", body: JSON.stringify(body) });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.code, "invalid_project");
  }
  assert.equal((await json("/projects")).body.projects.length, beforeCount);
  const ok = await json("/projects", {
    method: "POST",
    body: JSON.stringify({ name: "Vertical", width: 1080, height: 1920, fps: 24 }),
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.project.timeline.fps, 24);
});

test("parsePort rejects malformed values instead of binding an ephemeral port", () => {
  assert.equal(parsePort(undefined), 4317);
  assert.equal(parsePort("8080"), 8080);
  for (const bad of ["", " ", "abc", "43.17", "-1", "0", "65536", "0x10", "4317x"]) {
    assert.throws(() => parsePort(bad), /invalid PORT/, JSON.stringify(bad));
  }
});

function fakeProject(id: string): any {
  return { id, name: id, version: 1, createdAt: "t", updatedAt: "t", assets: [], colourGrades: [], opLog: [],
    timeline: { fps: 30, width: 16, height: 9, tracks: [] } };
}

test("JsonFileStore: missing file starts empty, corrupt file fails startup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tenx-store-"));
  const missing = new JsonFileStore(join(dir, "nope.json"));
  assert.deepEqual(missing.list(), []);

  const corrupt = join(dir, "corrupt.json");
  await writeFile(corrupt, "{not json", "utf8");
  assert.throws(() => new JsonFileStore(corrupt), /not valid JSON/);
  assert.equal(await readFile(corrupt, "utf8"), "{not json", "corrupt file is left untouched");

  const wrongShape = join(dir, "shape.json");
  await writeFile(wrongShape, JSON.stringify({ projects: "x" }), "utf8");
  assert.throws(() => new JsonFileStore(wrongShape), /unexpected shape/);

  // A directory where the file should be is a read error, not "missing".
  assert.throws(() => new JsonFileStore(dir), /cannot read/);
});

test("JsonFileStore: concurrent puts all persist; failed puts change nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tenx-store-"));
  const file = join(dir, "data.json");
  const store = new JsonFileStore(file);
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.put(fakeProject(`p${i}`))));
  assert.equal(store.list().length, 20);
  const reloaded = new JsonFileStore(file);
  assert.equal(reloaded.list().length, 20);

  // Break the filesystem underneath: replace the directory with a file.
  await rm(dir, { recursive: true, force: true });
  await writeFile(dir, "blocker", "utf8");
  await assert.rejects(() => store.put(fakeProject("unpersisted")));
  assert.equal(store.get("unpersisted"), undefined, "failed put must not appear in get/list");
  assert.equal(store.list().length, 20);
  await rm(dir, { force: true });
});

test("engine routes: CORS/security headers, 1MB body cap, duplicate aspects", async () => {
  const res = await fetch(`${base}/jobs`, { headers: { origin: "http://localhost:5173" } });
  assert.equal(res.headers.get("access-control-allow-origin"), "http://localhost:5173");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("content-security-policy"), "default-src 'none'");

  const big = await json("/probe", {
    method: "POST",
    body: JSON.stringify({ path: "/tmp/x.mp4", pad: "x".repeat(1_000_001) }),
  });
  assert.equal(big.status, 413);

  const dup = await json("/variants", {
    method: "POST",
    body: JSON.stringify({
      timeline: { fps: 30, width: 1920, height: 1080, tracks: [] },
      aspects: ["9:16", "9:16"],
    }),
  });
  assert.equal(dup.status, 400);
  assert.equal(dup.body.error.code, "invalid_aspect");
});

test("engine allowedRoots confinement resolves symlinks (input and output parent)", async () => {
  const root = await mkdtemp(join(tmpdir(), "tenx-root-"));
  const outside = await mkdtemp(join(tmpdir(), "tenx-outside-"));
  await writeFile(join(outside, "secret.mp4"), "x");
  await symlink(outside, join(root, "link"));
  await mkdir(join(root, "media"));
  const confined = createDaemon({
    jobsDir: await mkdtemp(join(tmpdir(), "tenx-jobs-")),
    allowedRoots: [root],
    jobTickMs: 5,
  });
  await new Promise<void>((resolve) => confined.listen(0, "127.0.0.1", resolve));
  const confinedBase = `http://127.0.0.1:${(confined.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${confinedBase}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:5173" },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() as any, headers: r.headers };
  };
  try {
    const escapeInput = await post("/probe", { path: join(root, "link", "secret.mp4") });
    assert.equal(escapeInput.status, 400);
    assert.equal(escapeInput.body.error.code, "path_not_allowed");
    assert.equal(escapeInput.headers.get("access-control-allow-origin"), "http://localhost:5173");

    const escapeOutput = await post("/render", {
      timeline: { fps: 30, width: 1920, height: 1080, tracks: [] },
      outputPath: join(root, "link", "out.mp4"),
    });
    assert.equal(escapeOutput.status, 400);
    assert.equal(escapeOutput.body.error.code, "path_not_allowed");

    // A dangling symlink as the output file itself must not escape either.
    await symlink(join(outside, "dangling.mp4"), join(root, "dangling.mp4"));
    const dangling = await post("/render", {
      timeline: { fps: 30, width: 1920, height: 1080, tracks: [] },
      outputPath: join(root, "dangling.mp4"),
    });
    assert.equal(dangling.status, 400);
    assert.equal(dangling.body.error.code, "path_not_allowed");
  } finally {
    await new Promise<void>((resolve) => confined.close(() => resolve()));
  }
});

test("wait:true render timeout maps to 504, not 400", async () => {
  const { EngineError } = await import("../../../packages/engine/src/index.ts");
  const ctx = createEngineContext({
    jobs: {
      start: async () => ({ id: "job_x", status: "running" }),
      waitFor: async () => { throw new EngineError("timeout", "job not finished in 600000ms"); },
    } as any,
    getProject: () => fakeProject("p1"),
  });
  const payload = Buffer.from(JSON.stringify({ projectId: "p1", outputPath: "/tmp/out.mp4", wait: true }));
  const req: any = {
    method: "POST",
    url: "/render",
    headers: { origin: "http://localhost:5173" },
    async *[Symbol.asyncIterator]() { yield payload; },
  };
  let status = 0;
  let headers: Record<string, string> = {};
  let text = "";
  const res: any = {
    writeHead(s: number, h: Record<string, string>) { status = s; headers = h; },
    end(t: string) { text = t; },
  };
  assert.equal(await handleEngineRoute(req, res, ctx), true);
  assert.equal(status, 504);
  assert.equal(JSON.parse(text).error.code, "timeout");
  assert.equal(headers["access-control-allow-origin"], "http://localhost:5173");
});
