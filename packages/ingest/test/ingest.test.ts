import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyseReference, assertExportable, buildYtDlpArgs, classifyLinkReference,
  detectYtDlp, downloadUrl, estimateTempoBpm, extractAudio, gradeFromReferenceFile,
  isPrivateIp, linkReference, profileToMatchPlan, provenanceFromStock,
  validateAndResolve, validatePublicHttpsUrl,
} from "../src/index.ts";
import { gradeFromReference } from "../../colour/src/index.ts";
import { FFMPEG, run } from "../../engine/src/index.ts";

const RIGHTS = { rightsBasis: "personal-reference" as const, rightsConfirmed: true };
const publicLookup = async () => [{ address: "93.184.216.34" }];

test("URL validation: https + public host only", () => {
  assert.equal(validatePublicHttpsUrl("https://www.youtube.com/watch?v=abc").hostname, "www.youtube.com");
  for (const bad of [
    "http://example.com/v.mp4", "https://localhost/v.mp4", "https://127.0.0.1/v.mp4",
    "https://[::1]/v.mp4", "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.5/v.mp4", "https://192.168.1.1/v.mp4", "https://172.16.0.9/v.mp4",
    "https://100.64.0.1/v.mp4", "https://user:pass@example.com/v.mp4",
    "https://example.com:8443/v.mp4", "https://intranet/v.mp4", "ftp://example.com/v",
    "https://box.local/v.mp4", "not a url",
  ]) {
    assert.throws(() => validatePublicHttpsUrl(bad), Error, bad);
  }
  assert.equal(isPrivateIp("8.8.8.8"), false);
  assert.equal(isPrivateIp("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateIp("fd00::1"), true);
  assert.equal(isPrivateIp("2606:4700:4700::1111"), false);
});

test("DNS rebinding: public name resolving to private IP is refused", async () => {
  await assert.rejects(
    validateAndResolve("https://evil.example.com/v.mp4", async () => [{ address: "127.0.0.1" }]),
    /non-public/,
  );
  const ok = await validateAndResolve("https://example.com/v.mp4", publicLookup);
  assert.equal(ok.hostname, "example.com");
});

test("download: redirects re-validated, atomic .part, size cap, hash", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ingest-"));
  const dest = join(dir, "clip.mp4");
  const fetchFn = (async (input: string) => {
    if (input.includes("start")) {
      return new Response(null, { status: 302, headers: { location: "https://cdn.example.com/final.mp4" } });
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-length": "4" } });
  }) as typeof fetch;
  const dl = await downloadUrl("https://example.com/start", dest, { fetchFn, lookupFn: publicLookup });
  assert.equal(dl.redirects, 1);
  assert.equal(dl.sizeBytes, 4);
  assert.match(dl.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual([...(await readFile(dest))], [1, 2, 3, 4]);
  assert.deepEqual(await readdir(dir), ["clip.mp4"]); // no .part left

  // Redirect downgrade to http and to metadata IP must be refused.
  for (const location of ["http://cdn.example.com/f.mp4", "https://169.254.169.254/latest"]) {
    const evil = (async () => new Response(null, { status: 302, headers: { location } })) as typeof fetch;
    await assert.rejects(
      downloadUrl("https://example.com/start", join(dir, "x.mp4"), { fetchFn: evil, lookupFn: publicLookup }),
    );
  }
  // Size cap aborts and cleans partial.
  const big = (async () => new Response(new Uint8Array(100), { status: 200 })) as typeof fetch;
  await assert.rejects(
    downloadUrl("https://example.com/big", join(dir, "big.mp4"), { fetchFn: big, lookupFn: publicLookup, maxBytes: 10 }),
    /cap/,
  );
  assert.ok(!(await readdir(dir)).some((f) => f.endsWith(".part")));
});

test("yt-dlp args: argv only, rights required, playlist cap, no bypass flags", () => {
  const args = buildYtDlpArgs("https://www.youtube.com/watch?v=abc%3Brm%20-rf", "/tmp/dl", {
    mode: "audio", audioFormat: "mp3", subtitles: true, rights: RIGHTS,
  });
  assert.equal(args[args.length - 1].startsWith("https://www.youtube.com/"), true);
  assert.equal(args[args.length - 2], "--");
  assert.ok(args.includes("--no-playlist"));
  assert.ok(args.includes("--audio-format") && args.includes("mp3"));
  assert.ok(!args.some((a) => /cookies|extractor-args|age/.test(a)));
  const capped = buildYtDlpArgs("https://youtube.com/playlist?list=x", "/tmp/dl", {
    mode: "video", playlistCap: 999, rights: RIGHTS,
  });
  assert.equal(capped[capped.indexOf("--playlist-end") + 1], "25");
  assert.throws(() => buildYtDlpArgs("https://youtube.com/watch?v=x", "/tmp/dl", {
    mode: "video", rights: { rightsBasis: "unknown", rightsConfirmed: false },
  }), /rights/i);
});

test("yt-dlp absence degrades gracefully", async () => {
  const status = await detectYtDlp("yt-dlp-definitely-not-installed-xyz");
  assert.equal(status.available, false);
  assert.match(status.hint ?? "", /Install/);
});

test("provenance export gate", () => {
  const base = {
    sourceUrl: "https://youtube.com/watch?v=x", fetchedAt: new Date().toISOString(),
    fetcher: "yt-dlp" as const, rightsConfirmed: true,
  };
  assert.throws(() => assertExportable({ ...base, rightsBasis: "personal-reference" }), /reference only/);
  assert.throws(() => assertExportable({ ...base, rightsBasis: "unknown" }), /reference only/);
  assert.throws(() => assertExportable(undefined), /provenance/);
  assertExportable({ ...base, rightsBasis: "own-content" });
  assertExportable({ ...base, rightsBasis: "creative-commons", licenceNote: "CC BY 4.0" });
  assert.throws(() => assertExportable({ ...base, rightsBasis: "licensed" }), /licence note/);
});

test("link references classified per studio with provenance", () => {
  assert.equal(classifyLinkReference("https://x.com/a.jpg"), "image");
  assert.equal(classifyLinkReference("https://x.com/a.cube"), "lut");
  assert.equal(classifyLinkReference("https://youtu.be/abc"), "video");
  const ref = linkReference("https://x.com/song.mp3", RIGHTS);
  assert.equal(ref.studio, "music");
  assert.equal(ref.provenance.rightsBasis, "personal-reference");
  const stock = provenanceFromStock({
    id: "1", title: "City", kind: "video", downloadUrl: "https://cdn.example.com/c.mp4",
    licence: "CC0", provider: "test",
  });
  assert.equal(stock.rightsBasis, "creative-commons");
});

test("tempo estimator finds a click track", () => {
  const sr = 8000, pcm = new Float32Array(sr * 12);
  for (let beat = 0; beat < 24; beat++) {
    const at = Math.floor(beat * 0.5 * sr); // 120 BPM
    for (let i = 0; i < 400; i++) pcm[at + i] = Math.sin(i / 10) * (1 - i / 400);
  }
  const est = estimateTempoBpm(pcm, sr);
  assert.ok(est.bpm && Math.abs(est.bpm - 120) <= 4, `bpm=${est.bpm}`);
});

test("grade-from-reference: warm cast pushes correction warm, LUT baked, warnings", () => {
  // Reference: strongly warm/orange image; source: neutral grey.
  const warm = new Uint8ClampedArray(64 * 64 * 3);
  const neutral = new Uint8ClampedArray(64 * 64 * 3);
  for (let i = 0; i < 64 * 64; i++) {
    warm.set([230, 150, 70], i * 3);
    neutral.set([128, 128, 128], i * 3);
  }
  const r = gradeFromReference(warm, neutral, { channels: 3 });
  assert.equal(r.intensity, 0.6);
  assert.ok((r.grade.temperature ?? 0) > 0, "warm reference -> warm grade");
  assert.ok(r.grade.cdl.offset[0] > r.grade.cdl.offset[2], "red offset exceeds blue");
  assert.match(r.cubeText ?? "", /LUT_3D_SIZE/);
  assert.equal(r.preview.length, 5);
  assert.ok(r.node.hslQualifiers?.[0].name === "skin-protect");
  // Clipped/stylised reference warns + lower confidence.
  const clipped = new Uint8ClampedArray(64 * 64 * 3).fill(255);
  const r2 = gradeFromReference(clipped, neutral, { channels: 3 });
  assert.ok(r2.warnings.some((w) => /clipped/.test(w)));
  assert.ok(r2.confidence < r.confidence);
});

test("reference profile + grade-from-file + extract-audio on generated media", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ingest-media-"));
  const video = join(dir, "ref.mp4");
  // Two colour segments (cut at 2s) + 440Hz tone: known structure.
  await run(FFMPEG, [
    "-hide_banner", "-y",
    "-f", "lavfi", "-i", "color=c=orange:s=270x480:r=24:d=2",
    "-f", "lavfi", "-i", "color=c=teal:s=270x480:r=24:d=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:d=4",
    "-filter_complex", "[0][1]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-map", "2:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", video,
  ]);
  const profile = await analyseReference(video);
  assert.equal(profile.aspect, "9:16");
  assert.ok(profile.durationMs > 3500 && profile.durationMs < 4500);
  assert.ok(profile.cuts.count >= 1, `cuts=${profile.cuts.count}`);
  assert.ok(profile.colour.warmth !== 0);
  const plan = profileToMatchPlan(profile);
  assert.ok(plan.ops.some((o) => o.type === "colour.upsertGrade"));
  assert.ok(plan.warnings.some((w) => /do not reuse/.test(w)));

  const img = join(dir, "warm.png");
  await run(FFMPEG, ["-hide_banner", "-y", "-f", "lavfi", "-i", "color=c=0xE69646:s=128x128", "-frames:v", "1", img]);
  const graded = await gradeFromReferenceFile(img);
  assert.ok((graded.grade.temperature ?? 0) > 0);
  assert.equal(graded.ops[0].type, "colour.upsertGrade");

  const audio = await extractAudio(video, join(dir, "out.wav"), "wav");
  assert.ok(audio.durationMs > 3000);
  assert.equal(audio.stemHandoff.suggestedStems.length, 4);
  await writeFile(join(dir, "keep.txt"), "x");
});
