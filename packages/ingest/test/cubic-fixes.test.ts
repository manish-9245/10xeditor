import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertExportable, classifyLinkReference, detectCuts, extractAudio,
  isPrivateIp, isExportable, linkReference, profileToMatchPlan,
  provenanceFromStock, validatePublicHttpsUrl, ytDlpDownload, ytDlpMetadata,
  type ReferenceProfile,
} from "../src/index.ts";
import { FFMPEG, run } from "../../engine/src/index.ts";

const RIGHTS = { rightsBasis: "personal-reference" as const, rightsConfirmed: true };
const privateLookup = async () => [{ address: "169.254.169.254" }];

test("trailing-dot hosts cannot bypass local/internal checks", () => {
  for (const bad of [
    "https://localhost./v.mp4", "https://box.local./v.mp4",
    "https://db.internal./v.mp4", "https://sub.localhost./v.mp4",
    "https://example..com/v.mp4",
  ]) {
    assert.throws(() => validatePublicHttpsUrl(bad), Error, bad);
  }
  assert.equal(validatePublicHttpsUrl("https://example.com./v.mp4").hostname, "example.com.");
});

test("IPv6 special-purpose ranges are non-public", () => {
  for (const ip of [
    "fec0::1", "100::1", "2001::1", "2001:2::1", "2001:20::1",
    "2002:7f00:1::1", "5f00::1", "64:ff9b:1::a9fe:a9fe", "64:ff9b::a9fe:a9fe",
  ]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  assert.equal(isPrivateIp("2001:4860:4860::8888"), false);
  assert.equal(isPrivateIp("2606:4700:4700::1111"), false);
});

test("yt-dlp DNS-validates before invocation (metadata + download)", async () => {
  // A name resolving to the metadata address must be refused before the
  // (nonexistent) binary is even spawned: the error is the DNS refusal,
  // not ytdlp_missing.
  await assert.rejects(
    ytDlpMetadata("https://evil.example.com/watch?v=x", "yt-dlp-definitely-not-installed-xyz", privateLookup),
    /non-public/,
  );
  await assert.rejects(
    ytDlpDownload("https://evil.example.com/watch?v=x", "/tmp/dl", {
      mode: "video", rights: RIGHTS, lookupFn: privateLookup,
    }, "yt-dlp-definitely-not-installed-xyz"),
    /non-public/,
  );
});

test("export gate is a strict whitelist", () => {
  const base = {
    sourceUrl: "https://example.com/v.mp4", fetchedAt: new Date().toISOString(),
    fetcher: "yt-dlp" as const, rightsConfirmed: true,
  };
  assertExportable({ ...base, rightsBasis: "own-content" });
  // Unrecognised basis fails closed (denylist would have passed it).
  assert.equal(isExportable({ ...base, rightsBasis: "whatever" as never }), false);
  // Truthy-but-not-true confirmation is not a confirmation.
  assert.equal(isExportable({ ...base, rightsBasis: "own-content", rightsConfirmed: "yes" as never }), false);
  // CC without a licence note is refused, like licensed.
  assert.equal(isExportable({ ...base, rightsBasis: "creative-commons" }), false);
  // Incomplete provenance shape is refused.
  assert.equal(isExportable({ ...base, rightsBasis: "own-content", fetchedAt: "not-a-date" }), false);
  assert.equal(isExportable({ ...base, rightsBasis: "own-content", fetcher: "curl" as never }), false);
});

test("stock provenance: basis per licence family, no auto-confirmation", () => {
  const mk = (licence: string) => provenanceFromStock({
    id: "1", title: "City", kind: "video",
    downloadUrl: "https://cdn.example.com/c.mp4", licence, provider: "test",
  });
  const cc0 = mk("CC0");
  assert.equal(cc0.rightsBasis, "creative-commons");
  assert.equal(cc0.rightsConfirmed, false); // licence string alone never confirms
  assert.equal(isExportable(cc0), false);
  assert.equal(isExportable({ ...cc0, rightsConfirmed: true }), true);
  // Proprietary stock licence is "licensed", not Creative Commons.
  assert.equal(mk("Pexels License").rightsBasis, "licensed");
  // NC/ND terms do not clear a general export.
  assert.equal(mk("CC BY-NC 4.0").rightsBasis, "unknown");
  assert.equal(mk("CC BY-ND 4.0").rightsBasis, "unknown");
  assert.equal(mk("CC BY-SA 4.0").rightsBasis, "creative-commons");
  // Explicit user confirmation is honoured for usable licences only.
  const confirmed = provenanceFromStock({
    id: "1", title: "City", kind: "video",
    downloadUrl: "https://cdn.example.com/c.mp4", licence: "CC BY 4.0", provider: "test",
  }, { rightsConfirmed: true });
  assert.equal(confirmed.rightsConfirmed, true);
});

test("detectCuts refuses non-local paths before ffmpeg", async () => {
  await assert.rejects(detectCuts("https://example.com/ref.mp4"), /non-local|refusing/);
  await assert.rejects(detectCuts("/definitely/not/here.mp4"), /cannot read/);
});

test("profileToMatchPlan emits setTempo only when the project has music", () => {
  const profile = {
    version: 1, analysedAt: new Date().toISOString(), durationMs: 8000, aspect: "9:16",
    cuts: { atMs: [], count: 0, cutsPerMinute: 10, medianShotMs: 2000 },
    loudness: {}, colour: { meanRgb: [128, 128, 128], saturation: 0.3, warmth: 0, contrast: 0.5 },
    captions: { present: false, style: "unknown", position: "unknown" },
    tempo: { bpm: 120, confidence: 0.9, energy: "medium" },
    structure: { hookMs: 1000, beats: [] }, warnings: [],
  } as ReferenceProfile;
  const noMusic = profileToMatchPlan(profile);
  assert.ok(!noMusic.ops.some((o) => o.type === "music.setTempo"));
  assert.ok(noMusic.notes.some((n) => /120 BPM/.test(n)));
  const withMusic = profileToMatchPlan(profile, { hasMusic: true });
  assert.ok(withMusic.ops.some((o) => o.type === "music.setTempo"));
  // Absurd tempo from a hand-edited profile emits nothing.
  const absurd = profileToMatchPlan(
    { ...profile, tempo: { bpm: Number.NaN, confidence: 1, energy: "low" } },
    { hasMusic: true },
  );
  assert.ok(!absurd.ops.some((o) => o.type === "music.setTempo"));
});

test("linkReference validates URL + kind; classify matches hostnames", () => {
  assert.throws(() => linkReference("https://localhost./x.mp3", RIGHTS), /local|internal/);
  assert.throws(() => linkReference("http://example.com/x.mp3", RIGHTS), /https/);
  assert.throws(() => linkReference("https://example.com/x.mp3", RIGHTS, "bogus" as never), /kind/);
  assert.equal(classifyLinkReference("https://youtube.com.evil.example/watch"), "unknown");
  assert.equal(classifyLinkReference("https://evil.example/?u=youtube.com"), "unknown");
  assert.equal(classifyLinkReference("https://www.youtube.com/watch?v=x"), "video");
  assert.equal(linkReference("https://example.com/x.mp3", RIGHTS).provenance.sourceUrl,
    "https://example.com/x.mp3");
});

test("extractAudio: inherited format names refused; muxer is explicit", async () => {
  await assert.rejects(
    extractAudio("/tmp/whatever.mp4", "/tmp/out.wav", "toString" as never),
    /audio format/,
  );
  await assert.rejects(
    extractAudio("/tmp/whatever.mp4", "/tmp/out.wav", "constructor" as never),
    /audio format/,
  );
  // Output name carries no usable extension; the explicit muxer must win.
  const dir = await mkdtemp(join(tmpdir(), "ingest-audio-"));
  const src = join(dir, "tone.mp4");
  await run(FFMPEG, [
    "-hide_banner", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    "-c:a", "aac", src,
  ]);
  const out = await extractAudio(src, join(dir, "extracted.bin"), "wav");
  assert.equal(out.format, "wav");
  assert.ok(out.durationMs > 500);
});
