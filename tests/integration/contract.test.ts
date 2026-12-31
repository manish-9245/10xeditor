/**
 * Studio <-> daemon API contract tests.
 *
 * These pin the wire shapes the studio (and MCP server) consume: field
 * names and types for /health, /projects, /providers, /packs, /jobs and
 * /ingest/status, the {error:{code,message}} envelope on every failure,
 * security headers on success AND error responses, and CORS that reflects
 * localhost origins only. If a shape changes here, a consumer breaks —
 * update the consumer and this file together.
 *
 * Providers are faked (helpers.fakeProviders) so the contract is exact and
 * hermetic; packs are the real builtin packs.
 */
import { test, before, after } from "node:test";
import {
  DaemonClient,
  expectArray, expectBoolean, expectNonEmptyString, expectNumber, expectOneOf,
  expectRecord, expectString, guard, isRecord, makeTempDir, pollJob,
  recorderFor, removeDir, startDaemon,
  type HttpResponse, type Recorder, type TestDaemon,
} from "./helpers.ts";

let daemon: TestDaemon;
let workDir: string;

before(async () => {
  workDir = await makeTempDir("tenx-contract");
  daemon = await startDaemon({ workDir });
});

after(async () => {
  await daemon.close();
  await removeDir(workDir);
});

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'",
};

function assertSecurityHeaders(rec: Recorder, res: HttpResponse, what: string): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    rec.assertEqual(res.headers.get(name), value, `${what}: header ${name}`);
  }
  const contentType = res.headers.get("content-type") ?? "";
  rec.assert(contentType.startsWith("application/json"),
    `${what}: content-type is JSON, got ${JSON.stringify(contentType)}`, { contentType });
}

function assertErrorEnvelope(
  rec: Recorder, res: HttpResponse, status: number, what: string, code?: string,
): void {
  rec.assertEqual(res.status, status, `${what}: HTTP status`);
  const body = expectRecord(rec, res.body, `${what} body`);
  rec.assertDeepEqual(Object.keys(body), ["error"], `${what}: body is exactly the error envelope`);
  const error = expectRecord(rec, body.error, `${what} error`);
  expectNonEmptyString(rec, error.code, `${what} error.code`);
  expectNonEmptyString(rec, error.message, `${what} error.message`);
  if (code !== undefined) rec.assertEqual(error.code, code, `${what}: error code`);
  rec.assert(!("stack" in error), `${what}: error must not leak a stack trace`, { error });
  assertSecurityHeaders(rec, res, what);
}

function assertProjectSummary(rec: Recorder, value: unknown, path: string): Record<string, unknown> {
  const summary = expectRecord(rec, value, path);
  expectNonEmptyString(rec, summary.id, `${path}.id`);
  expectString(rec, summary.name, `${path}.name`);
  expectNonEmptyString(rec, summary.createdAt, `${path}.createdAt`);
  expectNonEmptyString(rec, summary.updatedAt, `${path}.updatedAt`);
  rec.assert(!Number.isNaN(Date.parse(summary.createdAt as string)),
    `${path}.createdAt is an ISO timestamp`, { createdAt: summary.createdAt });
  expectNumber(rec, summary.durationMs, `${path}.durationMs`);
  expectNumber(rec, summary.assets, `${path}.assets (count)`);
  expectNumber(rec, summary.ops, `${path}.ops (count)`);
  return summary;
}

function assertFullProject(rec: Recorder, value: unknown, path: string): Record<string, unknown> {
  const project = expectRecord(rec, value, path);
  expectNonEmptyString(rec, project.id, `${path}.id`);
  expectString(rec, project.name, `${path}.name`);
  rec.assertEqual(project.version, 1, `${path}.version`);
  expectNonEmptyString(rec, project.createdAt, `${path}.createdAt`);
  expectNonEmptyString(rec, project.updatedAt, `${path}.updatedAt`);
  expectArray(rec, project.assets, `${path}.assets`);
  expectArray(rec, project.colourGrades, `${path}.colourGrades`);
  expectArray(rec, project.opLog, `${path}.opLog`);
  const timeline = expectRecord(rec, project.timeline, `${path}.timeline`);
  expectNumber(rec, timeline.fps, `${path}.timeline.fps`);
  expectNumber(rec, timeline.width, `${path}.timeline.width`);
  expectNumber(rec, timeline.height, `${path}.timeline.height`);
  for (const [i, track] of expectArray(rec, timeline.tracks, `${path}.timeline.tracks`).entries()) {
    const t = expectRecord(rec, track, `${path}.timeline.tracks[${i}]`);
    expectNonEmptyString(rec, t.id, `${path}.timeline.tracks[${i}].id`);
    expectOneOf(rec, t.kind, ["video", "audio", "caption", "effect"], `${path}.timeline.tracks[${i}].kind`);
    expectString(rec, t.name, `${path}.timeline.tracks[${i}].name`);
    expectArray(rec, t.clips, `${path}.timeline.tracks[${i}].clips`);
  }
  return project;
}

function assertJob(rec: Recorder, value: unknown, path: string): Record<string, unknown> {
  const job = expectRecord(rec, value, path);
  expectNonEmptyString(rec, job.id, `${path}.id`);
  expectNonEmptyString(rec, job.kind, `${path}.kind`);
  expectOneOf(rec, job.status,
    ["queued", "running", "done", "failed", "cancelled", "interrupted"], `${path}.status`);
  const progress = expectNumber(rec, job.progress, `${path}.progress`);
  rec.assert(progress >= 0 && progress <= 100, `${path}.progress is 0..100`, { progress });
  expectNumber(rec, job.attempts, `${path}.attempts`);
  expectNonEmptyString(rec, job.createdAt, `${path}.createdAt`);
  expectNonEmptyString(rec, job.updatedAt, `${path}.updatedAt`);
  const spec = expectRecord(rec, job.spec, `${path}.spec`);
  expectNonEmptyString(rec, spec.kind, `${path}.spec.kind`);
  if (job.error !== undefined) {
    const error = expectRecord(rec, job.error, `${path}.error`);
    expectNonEmptyString(rec, error.code, `${path}.error.code`);
    expectNonEmptyString(rec, error.message, `${path}.error.message`);
  }
  return job;
}

test("contract: GET /health and GET / describe the daemon", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  const client = daemon.clientFor(rec);
  await guard(rec, async () => {
    const health = await client.get("/health");
    client.expectStatus(health, 200, "health");
    assertSecurityHeaders(rec, health, "health");
    rec.assertEqual(health.body.ok, true, "health.ok");
    rec.assertEqual(health.body.name, "10xeditor-daemon", "health.name");
    expectNonEmptyString(rec, health.body.version, "health.version");
    rec.assert(expectNumber(rec, health.body.uptimeMs, "health.uptimeMs") >= 0,
      "health.uptimeMs is non-negative");
    expectNonEmptyString(rec, health.body.store, "health.store");

    const root = await client.get("/");
    client.expectStatus(root, 200, "root");
    assertSecurityHeaders(rec, root, "root");
    rec.assertEqual(root.body.name, "10xeditor-daemon", "root.name");
    expectNonEmptyString(rec, root.body.version, "root.version");
    const endpoints = expectArray(rec, root.body.endpoints, "root.endpoints")
      .map((e) => expectString(rec, e, "root.endpoints[]"));
    for (const expected of ["GET /health", "GET /projects", "POST /projects",
      "GET /providers?capability=director&refresh=1", "GET /packs",
      "POST /render", "GET /jobs", "POST /director/plan", "GET /ingest/status"]) {
      rec.assert(endpoints.includes(expected), `root.endpoints lists ${expected}`, { endpoints });
    }
  });
});

test("contract: /projects create/list/get shapes (summary vs full IR)", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  const client = daemon.clientFor(rec);
  await guard(rec, async () => {
    const created = await client.post("/projects", { name: "Contract cut", width: 1280, height: 720, fps: 24 });
    client.expectStatus(created, 201, "create project");
    assertSecurityHeaders(rec, created, "create project");
    const project = assertFullProject(rec, created.body.project, "project");
    const projectId = project.id as string;
    rec.assertEqual(project.name, "Contract cut", "project.name");
    const timeline = expectRecord(rec, project.timeline, "project.timeline");
    rec.assertEqual(timeline.width, 1280, "timeline.width honours the request");
    rec.assertEqual(timeline.height, 720, "timeline.height honours the request");
    rec.assertEqual(timeline.fps, 24, "timeline.fps honours the request");

    const defaults = await client.post("/projects", {});
    client.expectStatus(defaults, 201, "create project with defaults");
    const defaultProject = assertFullProject(rec, defaults.body.project, "project");
    expectNonEmptyString(rec, defaultProject.name, "default project.name");
    const defaultTimeline = expectRecord(rec, defaultProject.timeline, "project.timeline");
    rec.assertEqual(defaultTimeline.width, 1920, "default width is 1920");
    rec.assertEqual(defaultTimeline.height, 1080, "default height is 1080");
    rec.assertEqual(defaultTimeline.fps, 30, "default fps is 30");

    const list = await client.get("/projects");
    client.expectStatus(list, 200, "list projects");
    assertSecurityHeaders(rec, list, "list projects");
    const summaries = expectArray(rec, list.body.projects, "projects")
      .map((p, i) => assertProjectSummary(rec, p, `projects[${i}]`));
    const mine = summaries.find((p) => p.id === projectId);
    rec.assert(mine !== undefined, "created project appears in the list", { summaries });
    rec.assertEqual(mine!.name, "Contract cut", "summary name");
    rec.assertEqual(mine!.assets, 0, "summary asset count");
    rec.assertEqual(mine!.ops, 0, "summary op count");
    rec.assertEqual(mine!.durationMs, 0, "summary duration of an empty timeline");
    rec.assert(!("timeline" in mine!), "list returns summaries, not full IR", { summary: mine });

    // Trailing slash is tolerated by the router.
    const slashed = await client.get("/projects/");
    client.expectStatus(slashed, 200, "list projects with trailing slash");

    const fetched = await client.get(`/projects/${projectId}`);
    client.expectStatus(fetched, 200, "get project");
    const full = assertFullProject(rec, fetched.body.project, "project");
    rec.assertEqual(full.id, projectId, "fetched project id");
    rec.assertDeepEqual(full, project, "get returns the created project unchanged");

    const missing = await client.get("/projects/does-not-exist");
    assertErrorEnvelope(rec, missing, 404, "get missing project", "project_not_found");

    for (const bad of [{ width: 0 }, { height: -1 }, { fps: 0 }, { fps: 241 }, { width: "wide" }]) {
      const res = await client.post("/projects", bad);
      assertErrorEnvelope(rec, res, 400, `create project ${JSON.stringify(bad)}`, "invalid_project");
    }
  });
});

test("contract: /providers shapes, capability ranking and allowCloud", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  const client = daemon.clientFor(rec);
  await guard(rec, async () => {
    const res = await client.get("/providers");
    client.expectStatus(res, 200, "providers");
    assertSecurityHeaders(rec, res, "providers");
    const providers = expectArray(rec, res.body.providers, "providers")
      .map((p, i) => expectRecord(rec, p, `providers[${i}]`));
    rec.assertEqual(providers.length, 4, "fake provider set is served verbatim");
    for (const [i, provider] of providers.entries()) {
      const path = `providers[${i}]`;
      expectNonEmptyString(rec, provider.id, `${path}.id`);
      expectNonEmptyString(rec, provider.name, `${path}.name`);
      expectOneOf(rec, provider.kind, ["coding-tool", "local-model", "api-key"], `${path}.kind`);
      for (const capability of expectArray(rec, provider.capabilities, `${path}.capabilities`)) {
        expectOneOf(rec, capability, ["director", "vision", "asr", "tts", "music", "image"],
          `${path}.capabilities[]`);
      }
      expectBoolean(rec, provider.available, `${path}.available`);
      expectString(rec, provider.detail, `${path}.detail`);
      const badges = expectRecord(rec, provider.badges, `${path}.badges`);
      expectOneOf(rec, badges.privacy, ["local", "cloud"], `${path}.badges.privacy`);
      expectOneOf(rec, badges.cost, ["free", "subscription", "metered"], `${path}.badges.cost`);
      expectOneOf(rec, badges.latency, ["low", "medium", "high"], `${path}.badges.latency`);
      // Secrets never ride along: only the env var NAME may be exposed.
      rec.assert(!("apiKey" in provider) && !("key" in provider) && !("token" in provider),
        `${path} must not carry a secret value`, { provider });
    }
    const openai = providers.find((p) => p.id === "openai");
    rec.assertEqual(openai?.available, false, "unavailable provider is reported, not hidden");
    rec.assertEqual(openai?.envVar, "OPENAI_API_KEY", "env var name (not value) is exposed");

    const rankedRes = await client.get("/providers?capability=director");
    client.expectStatus(rankedRes, 200, "providers?capability=director");
    rec.assertEqual(rankedRes.body.capability, "director", "capability echoes the query");
    expectArray(rec, rankedRes.body.providers, "providers");
    const ranked = expectArray(rec, rankedRes.body.ranked, "ranked")
      .map((r, i) => expectRecord(rec, r, `ranked[${i}]`));
    // Only available director-capable providers rank: ollama (local) first,
    // then the coding tool; unavailable openai and asr-only whisper excluded.
    rec.assertDeepEqual(ranked.map((r) => r.providerId), ["ollama", "claude-code"],
      "privacy-first ranking of available director providers");
    let previousScore = Number.POSITIVE_INFINITY;
    for (const [i, entry] of ranked.entries()) {
      expectNonEmptyString(rec, entry.providerId, `ranked[${i}].providerId`);
      const score = expectNumber(rec, entry.score, `ranked[${i}].score`);
      rec.assert(score <= previousScore, "ranked is sorted by descending score", { ranked });
      previousScore = score;
      const reasons = expectArray(rec, entry.reasons, `ranked[${i}].reasons`);
      rec.assert(reasons.length >= 1, "ranking is explainable: reasons are present", { entry });
      reasons.forEach((reason) => expectNonEmptyString(rec, reason, `ranked[${i}].reasons[]`));
    }

    const localOnly = await client.get("/providers?capability=director&allowCloud=0");
    client.expectStatus(localOnly, 200, "providers allowCloud=0");
    rec.assertDeepEqual(
      expectArray(rec, localOnly.body.ranked, "ranked").map(
        (r) => expectRecord(rec, r, "ranked[]").providerId),
      ["ollama"], "allowCloud=0 restricts routing to local providers");

    const asr = await client.get("/providers?capability=asr");
    client.expectStatus(asr, 200, "providers?capability=asr");
    rec.assertDeepEqual(
      expectArray(rec, asr.body.ranked, "ranked").map(
        (r) => expectRecord(rec, r, "ranked[]").providerId),
      ["whisper-local"], "asr capability routes to the local ASR provider");

    const refreshed = await client.get("/providers?refresh=1");
    client.expectStatus(refreshed, 200, "providers?refresh=1");
    expectArray(rec, refreshed.body.providers, "providers");

    const bogus = await client.get("/providers?capability=bogus");
    assertErrorEnvelope(rec, bogus, 400, "providers?capability=bogus", "invalid_capability");
  });
});

test("contract: /packs serves builtin packs with a stable shape", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  const client = daemon.clientFor(rec);
  await guard(rec, async () => {
    const res = await client.get("/packs");
    client.expectStatus(res, 200, "packs");
    assertSecurityHeaders(rec, res, "packs");
    const packs = expectArray(rec, res.body.packs, "packs")
      .map((p, i) => expectRecord(rec, p, `packs[${i}]`));
    rec.assert(packs.length >= 4, `builtin packs are served, got ${packs.length}`, { packs });
    const kinds = new Set<string>();
    const ids = new Set<string>();
    for (const [i, pack] of packs.entries()) {
      const path = `packs[${i}]`;
      const id = expectNonEmptyString(rec, pack.id, `${path}.id`);
      rec.assert(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id), `${path}.id is kebab-case`, { id });
      rec.assert(!ids.has(id), `pack ids are unique (${id})`, { id });
      ids.add(id);
      expectNonEmptyString(rec, pack.name, `${path}.name`);
      const version = expectNonEmptyString(rec, pack.version, `${path}.version`);
      rec.assert(/^\d+\.\d+\.\d+$/.test(version), `${path}.version is semver`, { version });
      kinds.add(expectOneOf(rec, pack.kind,
        ["recipe", "grade", "caption-style", "genre"], `${path}.kind`));
      expectNonEmptyString(rec, pack.description, `${path}.description`);
      expectArray(rec, pack.tags, `${path}.tags`)
        .forEach((tag) => expectString(rec, tag, `${path}.tags[]`));
      const payload = expectRecord(rec, pack.payload, `${path}.payload`);
      rec.assert(Object.keys(payload).length >= 1, `${path}.payload is non-empty`, { payload });
      if (pack.kind === "recipe") {
        const steps = expectArray(rec, payload.steps, `${path}.payload.steps`);
        rec.assert(steps.length >= 1, "recipe pack has steps", { payload });
        for (const [j, step] of steps.entries()) {
          const s = expectRecord(rec, step, `${path}.payload.steps[${j}]`);
          expectNonEmptyString(rec, s.id, `${path}.payload.steps[${j}].id`);
          expectNonEmptyString(rec, s.title, `${path}.payload.steps[${j}].title`);
          expectNonEmptyString(rec, s.action, `${path}.payload.steps[${j}].action`);
        }
      }
      if (pack.kind === "grade") {
        const grade = expectRecord(rec, payload.grade, `${path}.payload.grade`);
        const cdl = expectRecord(rec, grade.cdl, `${path}.payload.grade.cdl`);
        for (const key of ["slope", "offset", "power"]) {
          rec.assertEqual(expectArray(rec, cdl[key], `${path}.payload.grade.cdl.${key}`).length, 3,
            `grade cdl.${key} is an RGB triple`);
        }
      }
    }
    rec.assertDeepEqual([...kinds].sort(), ["caption-style", "genre", "grade", "recipe"],
      "builtin packs cover every pack kind");
  });
});

test("contract: /jobs lifecycle shapes and error envelope", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  const client = daemon.clientFor(rec);
  await guard(rec, async () => {
    const created = await client.post("/projects", { name: "Jobs contract" });
    client.expectStatus(created, 201, "create project");
    const projectId = assertFullProject(rec, created.body.project, "project").id as string;

    const empty = await client.get("/jobs");
    client.expectStatus(empty, 200, "list jobs");
    assertSecurityHeaders(rec, empty, "list jobs");
    expectArray(rec, empty.body.jobs, "jobs")
      .forEach((job, i) => assertJob(rec, job, `jobs[${i}]`));

    const queued = await client.post("/jobs", { kind: "qc", projectId });
    client.expectStatus(queued, 202, "queue qc job");
    assertSecurityHeaders(rec, queued, "queue qc job");
    const job = assertJob(rec, queued.body.job, "job");
    rec.assertEqual(job.kind, "qc", "job.kind echoes the request");
    rec.assertEqual(expectRecord(rec, job.spec, "job.spec").kind, "qc", "job.spec.kind");

    const done = await pollJob(client, job.id as string, { recorder: rec, what: "qc stub job" });
    assertJob(rec, done, "job");
    const result = expectRecord(rec, done.result, "job.result");
    rec.assertEqual(result.stub, true, "qc job is honestly labelled a stub");
    rec.assertEqual(result.kind, "qc", "stub result kind");
    rec.assertEqual(result.projectId, projectId, "stub result projectId");

    const list = await client.get("/jobs");
    client.expectStatus(list, 200, "list jobs after queueing");
    const listed = expectArray(rec, list.body.jobs, "jobs")
      .map((j, i) => assertJob(rec, j, `jobs[${i}]`));
    rec.assert(listed.some((j) => j.id === job.id),
      "POST /jobs and GET /jobs share one job manager", { listed: listed.map((j) => j.id) });

    const fetched = await client.get(`/jobs/${job.id as string}`);
    client.expectStatus(fetched, 200, "get job");
    rec.assertEqual(assertJob(rec, fetched.body.job, "job").id, job.id, "fetched job id");

    const missing = await client.get("/jobs/no-such-job");
    assertErrorEnvelope(rec, missing, 404, "get missing job", "job_not_found");

    const badKind = await client.post("/jobs", { kind: "explode", projectId });
    assertErrorEnvelope(rec, badKind, 400, "queue unknown job kind", "invalid_job_kind");

    const renderNoOutput = await client.post("/jobs", { kind: "render", projectId });
    assertErrorEnvelope(rec, renderNoOutput, 400, "render job without outputPath", "invalid_job");
    rec.assertIncludes(
      (expectRecord(rec, renderNoOutput.body.error, "error").message as string),
      "outputPath", "render-job error explains the missing field");

    const missingProject = await client.post("/jobs", { kind: "qc", projectId: "nope" });
    assertErrorEnvelope(rec, missingProject, 404, "job for missing project", "project_not_found");

    // A done job can be cancelled (idempotent record return) but not resumed.
    const cancelled = await client.post(`/jobs/${job.id as string}/cancel`, {});
    client.expectStatus(cancelled, 200, "cancel job");
    rec.assertEqual(assertJob(rec, cancelled.body.job, "job").id, job.id, "cancel returns the job");
    const resumed = await client.post(`/jobs/${job.id as string}/resume`, {});
    assertErrorEnvelope(rec, resumed, 409, "resume a done job", "job_not_resumable");
  });
});

test("contract: GET /ingest/status shape (yt-dlp optional, never required)", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  const client = daemon.clientFor(rec);
  await guard(rec, async () => {
    const res = await client.get("/ingest/status");
    client.expectStatus(res, 200, "ingest status");
    assertSecurityHeaders(rec, res, "ingest status");
    const ytDlp = expectRecord(rec, res.body.ytDlp, "ytDlp");
    const available = expectBoolean(rec, ytDlp.available, "ytDlp.available");
    if (available) {
      expectNonEmptyString(rec, ytDlp.version, "ytDlp.version");
    } else {
      // Absence degrades gracefully with an install hint, not an error.
      expectNonEmptyString(rec, ytDlp.hint, "ytDlp.hint");
    }
    rec.record("ingest status", res.body);
  });
});

test("contract: error envelope + security headers on every failure class", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  const client = daemon.clientFor(rec);
  await guard(rec, async () => {
    assertErrorEnvelope(rec, await client.get("/no-such-endpoint"), 404, "unknown route", "not_found");
    assertErrorEnvelope(rec,
      await client.request("/projects", { method: "DELETE" }), 404, "wrong method", "not_found");
    assertErrorEnvelope(rec, await client.post("/projects", "{broken"), 400, "bad JSON", "invalid_json");
    assertErrorEnvelope(rec, await client.post("/projects", "null"), 400, "null body", "invalid_json");
    assertErrorEnvelope(rec,
      await client.post("/ingest/link", { url: "https://example.com/x.jpg" }),
      400, "ingest rights gate", "rights_not_confirmed");
    assertErrorEnvelope(rec,
      await client.post("/variants", {
        timeline: { fps: 30, width: 320, height: 180, tracks: [] }, aspects: ["9:16", "9:16"],
      }),
      400, "duplicate variant aspects", "invalid_aspect");
    // Oversized bodies are 413 with the same envelope (1 MB cap).
    assertErrorEnvelope(rec,
      await client.post("/probe", { path: "/tmp/x.mp4", pad: "x".repeat(1_000_001) }),
      413, "oversized body", "body_too_large");
  });
});

test("contract: CORS reflects localhost origins only (incl. preflight)", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  const client = daemon.clientFor(rec);
  await guard(rec, async () => {
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:5173"]) {
      const res = await client.get("/health", { headers: { origin } });
      client.expectStatus(res, 200, `health with origin ${origin}`);
      rec.assertEqual(res.headers.get("access-control-allow-origin"), origin,
        `local origin ${origin} is reflected`);
      rec.assertEqual(res.headers.get("vary"), "Origin", "Vary: Origin is set when reflecting");
    }
    for (const origin of [
      "https://evil.example",
      "http://localhost.evil.example",
      "http://127.0.0.1.evil.example",
      "http://sub.localhost:5173",
      "null",
    ]) {
      const res = await client.get("/health", { headers: { origin } });
      client.expectStatus(res, 200, `health with origin ${origin}`);
      rec.assertEqual(res.headers.get("access-control-allow-origin"), null,
        `non-local origin ${origin} gets no CORS grant`);
    }
    const noOrigin = await client.get("/health");
    rec.assertEqual(noOrigin.headers.get("access-control-allow-origin"), null,
      "no Origin header -> no CORS grant");

    // CORS applies to engine/ingest routes and error responses too, not
    // just the core routes (a successful preflight must not be followed by
    // an unreadable response).
    const engineRes = await client.get("/jobs", { headers: { origin: "http://localhost:5173" } });
    rec.assertEqual(engineRes.headers.get("access-control-allow-origin"), "http://localhost:5173",
      "engine routes reflect local origins");
    const ingestRes = await client.get("/ingest/status", { headers: { origin: "http://localhost:5173" } });
    rec.assertEqual(ingestRes.headers.get("access-control-allow-origin"), "http://localhost:5173",
      "ingest routes reflect local origins");
    const errorRes = await client.get("/projects/nope", { headers: { origin: "http://localhost:5173" } });
    rec.assertEqual(errorRes.status, 404, "error response status");
    rec.assertEqual(errorRes.headers.get("access-control-allow-origin"), "http://localhost:5173",
      "error responses reflect local origins");

    const preflight = await client.request("/projects", {
      method: "OPTIONS",
      headers: {
        origin: "http://127.0.0.1:5173",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type, authorization",
      },
    });
    rec.assertEqual(preflight.status, 204, "preflight status");
    rec.assertEqual(preflight.headers.get("access-control-allow-origin"), "http://127.0.0.1:5173",
      "preflight reflects the local origin");
    rec.assertIncludes(preflight.headers.get("access-control-allow-methods") ?? "", "POST",
      "preflight allows POST");
    rec.assertIncludes(preflight.headers.get("access-control-allow-headers") ?? "", "authorization",
      "preflight allows the authorization header");
    expectNonEmptyString(rec, preflight.headers.get("access-control-max-age") ?? undefined,
      "preflight max-age");

    const evilPreflight = await client.request("/projects", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });
    rec.assertEqual(evilPreflight.headers.get("access-control-allow-origin"), null,
      "preflight from a non-local origin gets no CORS grant");
  });
});

test("contract: token auth guards everything except GET /health", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  const tokenDir = await makeTempDir("tenx-contract-token", t);
  const guarded = await startDaemon({ workDir: tokenDir, token: "integration-secret" });
  t.after(async () => { await guarded.close(); });
  await guard(rec, async () => {
    // Deliberately token-less client (guarded.client/clientFor carry it).
    const anon = new DaemonClient(guarded.base, { recorder: rec });
    const health = await anon.get("/health");
    anon.expectStatus(health, 200, "health needs no token");
    rec.assertEqual(health.body.ok, true, "health.ok without token");

    for (const path of ["/projects", "/providers", "/packs", "/jobs", "/ingest/status", "/"]) {
      assertErrorEnvelope(rec, await anon.get(path), 401, `unauthenticated GET ${path}`, "unauthorized");
    }
    assertErrorEnvelope(rec,
      await anon.post("/projects", { name: "nope" }), 401, "unauthenticated POST /projects", "unauthorized");
    assertErrorEnvelope(rec,
      await anon.get("/projects", { headers: { authorization: "Bearer wrong-token" } }),
      401, "wrong bearer token", "unauthorized");

    const bearer = await anon.get("/projects", { headers: { authorization: "Bearer integration-secret" } });
    anon.expectStatus(bearer, 200, "correct bearer token");
    expectArray(rec, bearer.body.projects, "projects");

    const headerToken = await anon.get("/projects", { headers: { "x-tenx-token": "integration-secret" } });
    anon.expectStatus(headerToken, 200, "x-tenx-token header");

    const authed = guarded.client; // carries the token automatically
    const created = await authed.post("/projects", { name: "Authed" });
    authed.expectStatus(created, 201, "authed client creates a project");
    rec.assert(isRecord(created.body.project), "authed create returns a project", { body: created.body });
  });
});
