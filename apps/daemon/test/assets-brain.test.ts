import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createDaemon } from "../src/server.ts";
import { parseRange } from "../src/assets.ts";
import { parsePlanSteps } from "../src/brain-routes.ts";

const execFileAsync = promisify(execFile);

let server: Server;
let base: string;
let assetsDir: string;
let invokeBehaviour: "plan" | "fail" = "plan";

const FAKE_PROVIDER = {
  id: "ollama", name: "Ollama", kind: "local-model" as const,
  capabilities: ["director" as const], available: true,
  detail: "fake", badges: { privacy: "local" as const, cost: "free" as const, latency: "low" as const },
  endpoint: "http://127.0.0.1:11434", models: ["llama3.1"],
};

before(async () => {
  assetsDir = await mkdtemp(join(tmpdir(), "tenx-assets-"));
  server = createDaemon({
    jobTickMs: 5,
    jobsDir: await mkdtemp(join(tmpdir(), "tenx-daemon-jobs-")),
    assetsDir,
    maxAssetBytes: 2_000_000,
    listProviders: async () => [FAKE_PROVIDER],
    invokeProviderFn: async (provider, req) => {
      if (invokeBehaviour === "fail") throw new Error("model exploded sk-should-not-leak-123456");
      if (req.system) assert.match(req.system, /Director brain/);
      return {
        providerId: provider.id, providerName: provider.name, kind: provider.kind,
        model: "llama3.1", durationMs: 1,
        text: JSON.stringify({ steps: [{
          id: "rename", title: "Rename project", confidence: 0.95,
          ops: [{ type: "project.rename", name: "Provider-planned cut" }],
        }] }),
      };
    },
    whisperAdapter: {
      detect: async () => ({ available: false, reason: "whisper.cpp binary (whisper-cli) not found on PATH; set WHISPER_CLI" }),
      transcribe: async () => ({
        available: false as const,
        reason: "whisper.cpp binary (whisper-cli) not found on PATH; set WHISPER_CLI",
        text: "" as const, cues: [] as [], words: [] as [],
      }),
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

/** Minimal MP4-looking bytes (ftyp box) — enough for sniffing; probe is
 *  exercised for real in the ffmpeg render test below. */
function fakeMp4(payload = "hello-media"): Buffer {
  const head = Buffer.alloc(16);
  head.writeUInt32BE(16, 0);
  head.write("ftypisom", 4, "latin1");
  return Buffer.concat([head, Buffer.from(payload)]);
}

async function upload(name: string, body: Buffer, contentType = "video/mp4", query = "") {
  const res = await fetch(`${base}/assets?name=${encodeURIComponent(name)}${query}`, {
    method: "POST",
    headers: { "content-type": contentType, origin: "http://localhost:5173" },
    body: new Uint8Array(body),
  });
  return { status: res.status, body: await res.json() as any, headers: res.headers };
}

async function json(path: string, init?: RequestInit) {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  return { status: res.status, body: await res.json() as any };
}

test("asset upload: content-addressed, deduped, metadata + list + get", async () => {
  const first = await upload("clip one.mp4", fakeMp4());
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const asset = first.body.asset;
  assert.match(asset.id, /^asset_[0-9a-f]{24}$/);
  assert.equal(asset.kind, "video");
  assert.equal(asset.mime, "video/mp4");
  assert.equal(asset.name, "clip one.mp4");
  assert.equal(asset.url, `/assets/${asset.id}/content`);
  assert.equal(first.body.deduped, false);
  // ffprobe on fake bytes fails gracefully; the asset is still stored.
  assert.ok(asset.probeError || asset.format, "probe outcome is reported either way");
  const blob = await readFile(asset.uri);
  assert.ok(blob.equals(fakeMp4()));

  const again = await upload("renamed.mp4", fakeMp4());
  assert.equal(again.status, 200);
  assert.equal(again.body.deduped, true);
  assert.equal(again.body.asset.id, asset.id, "same bytes -> same asset id");

  const list = await json("/assets");
  assert.ok(list.body.assets.some((a: any) => a.id === asset.id));
  const got = await json(`/assets/${asset.id}`);
  assert.equal(got.body.asset.sha256, asset.sha256);
  assert.equal((await json("/assets/asset_nope")).status, 404);
});

test("asset upload validation: type, magic bytes, declared type, empty, size", async () => {
  assert.equal((await upload("evil.exe", fakeMp4())).status, 415);
  const renamed = await upload("clip.mp4", Buffer.from("MZ\x90\x00 not media at all"));
  assert.equal(renamed.status, 415);
  assert.match(renamed.body.error.message, /do not look like/);
  assert.equal((await upload("clip.mp4", fakeMp4(), "image/png")).status, 415);
  assert.equal((await upload("clip.mp4", Buffer.alloc(0))).status, 400);
  const big = await upload("big.mp4", Buffer.concat([fakeMp4(), Buffer.alloc(2_000_001)]));
  assert.equal(big.status, 413);
  const noName = await fetch(`${base}/assets`, { method: "POST", body: new Uint8Array(fakeMp4()) });
  assert.equal(noName.status, 400);
});

test("asset content: full, Range (open/suffix/clamped), 416, HEAD, ETag 304", async () => {
  const { body } = await upload("range.mp4", fakeMp4("0123456789abcdef"));
  const asset = body.asset;
  const size = asset.sizeBytes;

  const full = await fetch(`${base}${asset.url}`, { headers: { origin: "http://localhost:5173" } });
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(full.headers.get("content-type"), "video/mp4");
  assert.equal(full.headers.get("access-control-allow-origin"), "http://localhost:5173");
  assert.equal((await full.arrayBuffer()).byteLength, size);

  const ranged = await fetch(`${base}${asset.url}`, { headers: { range: "bytes=4-11" } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-range"), `bytes 4-11/${size}`);
  const slice = Buffer.from(await ranged.arrayBuffer());
  assert.ok(slice.equals(fakeMp4("0123456789abcdef").subarray(4, 12)));

  const suffix = await fetch(`${base}${asset.url}`, { headers: { range: "bytes=-4" } });
  assert.equal(suffix.status, 206);
  assert.equal(Buffer.from(await suffix.arrayBuffer()).toString(), "cdef");

  const open = await fetch(`${base}${asset.url}`, { headers: { range: `bytes=${size - 2}-99999` } });
  assert.equal(open.status, 206);
  assert.equal(open.headers.get("content-range"), `bytes ${size - 2}-${size - 1}/${size}`);

  const invalid = await fetch(`${base}${asset.url}`, { headers: { range: `bytes=${size + 10}-` } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get("content-range"), `bytes */${size}`);

  const head = await fetch(`${base}${asset.url}`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(size));

  const etag = full.headers.get("etag")!;
  const cached = await fetch(`${base}${asset.url}`, { headers: { "if-none-match": etag } });
  assert.equal(cached.status, 304);
});

test("parseRange unit cases", () => {
  assert.equal(parseRange(undefined, 100), null);
  assert.deepEqual(parseRange("bytes=0-9", 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.equal(parseRange("bytes=100-", 100), "invalid");
  assert.equal(parseRange("items=0-9", 100), "invalid");
  assert.equal(parseRange("bytes=9-2", 100), "invalid");
});

test("upload attaches to project; sync replaces timeline with assetIds resolved", async () => {
  const created = await json("/projects", { method: "POST", body: JSON.stringify({ name: "Real media" }) });
  const projectId = created.body.project.id;
  const up = await upload("attach.mp4", fakeMp4("attach-me"), "video/mp4", `&projectId=${projectId}`);
  assert.equal(up.status, 201);
  assert.equal(up.body.attachedToProject, projectId);
  const assetId = up.body.asset.id;

  const project = (await json(`/projects/${projectId}`)).body.project;
  assert.equal(project.assets.length, 1);
  assert.equal(project.assets[0].id, assetId);
  assert.ok(project.assets[0].uri.startsWith(assetsDir));

  const synced = await json(`/projects/${projectId}/sync`, {
    method: "POST",
    body: JSON.stringify({
      timeline: {
        fps: 30, width: 1920, height: 1080,
        tracks: [{ id: "track_v1", kind: "video", name: "V1", clips: [
          { id: "clip1", assetId, startMs: 0, durationMs: 4000, label: "attach.mp4" },
        ] }],
      },
      assets: [{ id: assetId, kind: "video", name: "attach.mp4", uri: `asset://${assetId}` }],
    }),
  });
  assert.equal(synced.status, 200, JSON.stringify(synced.body));
  assert.ok(synced.body.project.assets[0].uri.startsWith(assetsDir), "asset:// resolved to blob path");
  assert.equal(synced.body.project.timeline.tracks[0].clips[0].assetId, assetId);

  const badSync = await json(`/projects/${projectId}/sync`, {
    method: "POST",
    body: JSON.stringify({
      timeline: { fps: 30, width: 1920, height: 1080, tracks: [] },
      assets: [{ id: "asset_missing", kind: "video", name: "x", uri: "asset://asset_missing" }],
    }),
  });
  assert.equal(badSync.status, 404);
  assert.equal(badSync.body.error.code, "asset_not_found");
});

test("director plan via provider, approve applies; failure falls back labelled", async () => {
  const created = await json("/projects", { method: "POST", body: JSON.stringify({ name: "Brain" }) });
  const projectId = created.body.project.id;

  invokeBehaviour = "plan";
  const planned = await json("/director/plan", {
    method: "POST",
    body: JSON.stringify({ projectId, prompt: "rename it", providerId: "ollama" }),
  });
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  assert.equal(planned.body.brain.providerId, "ollama");
  assert.equal(planned.body.brain.invoked, true);
  assert.equal(planned.body.plan.steps[0].title, "Rename project");
  assert.equal(planned.body.fallback, undefined);

  const approved = await json("/director/approve", {
    method: "POST", body: JSON.stringify({ projectId }),
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.project.name, "Provider-planned cut");

  invokeBehaviour = "fail";
  const fallback = await json("/director/plan", {
    method: "POST",
    body: JSON.stringify({ projectId, prompt: "add captions please", providerId: "ollama" }),
  });
  assert.equal(fallback.status, 200);
  assert.equal(fallback.body.fallback, "builtin");
  assert.match(fallback.body.providerError, /Ollama could not plan/);
  assert.ok(!fallback.body.providerError.includes("sk-should-not-leak"), "secrets redacted from providerError");
  assert.equal(fallback.body.plan.brain.kind, "builtin");
  invokeBehaviour = "plan";

  const builtin = await json("/director/plan", {
    method: "POST", body: JSON.stringify({ projectId, prompt: "add captions" }),
  });
  assert.equal(builtin.body.brain.kind, "builtin");
  assert.equal((await json("/director/plan", {
    method: "POST", body: JSON.stringify({ projectId, prompt: "x", providerId: "nope" }),
  })).status, 404);
});

test("providers/invoke + whisper status/transcribe graceful absence", async () => {
  invokeBehaviour = "plan";
  const invoked = await json("/providers/invoke", {
    method: "POST", body: JSON.stringify({ providerId: "ollama", prompt: "hi" }),
  });
  // The fake invoke returns a plan JSON; the endpoint just relays text.
  assert.equal(invoked.status, 200);
  assert.match(invoked.body.result.text, /steps/);

  const status = await json("/captions/whisper");
  assert.equal(status.status, 200);
  assert.equal(status.body.available, false);
  assert.match(status.body.reason, /WHISPER_CLI/);

  const up = await upload("voice.mp4", fakeMp4("voice"));
  const transcribed = await json("/captions/transcribe", {
    method: "POST", body: JSON.stringify({ assetId: up.body.asset.id }),
  });
  assert.equal(transcribed.status, 200, "whisper absence is graceful, not an error");
  assert.equal(transcribed.body.available, false);
  assert.equal((await json("/captions/transcribe", {
    method: "POST", body: JSON.stringify({ assetId: "asset_nope" }),
  })).status, 404);
});

test("parsePlanSteps: bare, fenced, capped, malformed", () => {
  assert.equal(parsePlanSteps('{"steps":[{"id":"a","title":"A","ops":[]}]}')[0].deferredReason,
    "Provider proposed this step without ops.");
  assert.equal(parsePlanSteps("```json\n[{\"title\":\"B\",\"ops\":[{\"type\":\"project.rename\",\"name\":\"x\"}]}]\n```")[0].id, "step-1");
  assert.throws(() => parsePlanSteps("no json here"), /no JSON/);
  assert.throws(() => parsePlanSteps('{"steps":[]}'), /no steps/);
});

test("real media end to end: ffmpeg clip -> upload+probe -> render by assetId", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tenx-realmedia-"));
  const clipPath = join(dir, "real.mp4");
  try {
    await execFileAsync("ffmpeg", [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=15:duration=2",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clipPath,
    ]);
  } catch {
    t.skip("ffmpeg unavailable");
    return;
  }
  const bytes = await readFile(clipPath);
  const up = await upload("real.mp4", bytes);
  assert.equal(up.status, 201, JSON.stringify(up.body));
  const asset = up.body.asset;
  assert.ok(asset.durationMs > 1500 && asset.durationMs < 3000, `probed duration ${asset.durationMs}`);
  assert.equal(asset.width, 320);
  assert.equal(asset.height, 240);
  assert.equal(asset.hasAudio, true);
  assert.equal(asset.hasVideo, true);

  const outputPath = join(dir, "rendered.mp4");
  const rendered = await json("/render", {
    method: "POST",
    body: JSON.stringify({
      wait: true,
      outputPath,
      timeline: {
        fps: 30, width: 320, height: 240,
        tracks: [{ id: "track_v1", kind: "video", name: "V1", clips: [
          { id: "clip1", assetId: asset.id, startMs: 0, durationMs: 2000, label: "real.mp4" },
        ] }],
      },
      assets: [{ id: asset.id, kind: "video", name: "real.mp4", uri: `asset://${asset.id}`,
        durationMs: asset.durationMs, width: 320, height: 240 }],
      grades: [],
      captions: "none",
    }),
  });
  assert.equal(rendered.status, 200, JSON.stringify(rendered.body));
  assert.equal(rendered.body.job.status, "done");
  const out = await stat(outputPath);
  assert.ok(out.size > 1000, `rendered file ${out.size} bytes`);
});
