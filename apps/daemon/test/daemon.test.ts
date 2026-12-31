import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createDaemon } from "../src/server.ts";

let server: Server;
let base: string;
let projectId: string;

before(async () => {
  server = createDaemon({
    jobTickMs: 5,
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

test("jobs run through their lifecycle (stub renderer, honest result)", async () => {
  const created = await json("/jobs", {
    method: "POST",
    body: JSON.stringify({ kind: "render", projectId }),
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
  assert.equal((await json("/jobs", { method: "POST", body: JSON.stringify({ kind: "explode" }) })).status, 400);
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
