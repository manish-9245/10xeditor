#!/usr/bin/env node
// Hero workflow demo, end to end, no API key: generate a talking-head-like
// clip -> Director plan (cleanup + captions + grade + music) -> approve ->
// render MP4 + 9:16 variant -> QC -> lofi score WAV.
// Usage: node scripts/demo-hero.mjs [outDir]   (needs ffmpeg + Node >=22.18)
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createProject, applyOps } from "../packages/core-ir/src/index.ts";
import { Director } from "../packages/director/src/index.ts";
import { renderTimeline, runQc } from "../packages/engine/src/index.ts";
import { generateMusic, renderToWav } from "../packages/music/src/index.ts";
import { humaniseNotes } from "../packages/craft/src/index.ts";

const out = resolve(process.argv[2] ?? "demo-out");
mkdirSync(out, { recursive: true });
const src = join(out, "talking-head.mp4");
console.log("1/6 generating sample footage (ffmpeg lavfi)…");
execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=8",
  "-f", "lavfi", "-i", "sine=frequency=180:duration=8", "-shortest",
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", src], { stdio: "ignore" });

let project = createProject("Hero demo", { width: 640, height: 360, fps: 30 });
const words = "um so today we are going to make an amazing video uh with captions and music".split(" ")
  .map((text, i) => ({ text, startMs: 300 + i * 480, endMs: 300 + i * 480 + 400 }));
project = applyOps(project, [
  { type: "asset.add", asset: { id: "a1", kind: "video", name: "talking-head.mp4", uri: src, durationMs: 8000, width: 640, height: 360 } },
  { type: "timeline.addTrack", track: { id: "v1", kind: "video", name: "Video", clips: [
    { id: "c1", assetId: "a1", startMs: 0, durationMs: 8000, caption: { text: words.map(w => w.text).join(" "), words } }] } },
], { actor: "demo" }).project;

console.log("2/6 Director planning (builtin brain, Natural taste preset)…");
const director = new Director();
const plan = await director.plan("clean up the talking head, remove fillers, add captions, natural grade, add lofi music", project);
console.log("   steps:", plan.steps.map(s => s.title).join(" | "));
console.log("   diff:", JSON.stringify(plan.diff?.summary ?? plan.diff));
const approved = director.approve(plan, project, { acknowledgeFlagged: true });
project = approved.project;
// Director QC reports `ok` (engine export QC below reports `pass`).
console.log("3/6 approved. QC:", approved.qc.ok ? "pass" : "issues", JSON.stringify(approved.qc.metrics));

console.log("4/6 rendering score WAV, then MP4 + 9:16 variant with the score mixed in…");
// The score the Director planned (project.music), humanised; fall back to
// a generated lofi loop if the plan did not add music. The WAV is added
// to the timeline as a music track so it is IN the MP4s (ducked under
// dialogue), not just a sidecar file.
const planned = project.music ?? generateMusic({ genre: "lofi", seed: 42, bars: 4 });
const music = {
  ...planned,
  tracks: planned.tracks.map(t => ({ ...t, notes: humaniseNotes(t.notes, { bpm: planned.bpm, seed: 7 }).notes })),
};
const scorePath = join(out, "score.wav");
writeFileSync(scorePath, renderToWav(music));
console.log("  ", scorePath);
// Trim the score clip to the picture length (cleanup shortened the
// timeline); a longer audio clip would extend the render with a tail.
const pictureEndMs = Math.max(0, ...project.timeline.tracks
  .filter(t => t.kind === "video")
  .flatMap(t => t.clips.map(c => c.startMs + c.durationMs)));
project = applyOps(project, [
  { type: "asset.add", asset: { id: "a_score", kind: "audio", name: "score.wav", uri: scorePath, durationMs: pictureEndMs } },
  { type: "timeline.addTrack", track: { id: "music1", kind: "audio", name: "Music score", clips: [
    { id: "score1", assetId: "a_score", startMs: 0, durationMs: pictureEndMs, gainDb: -14, label: "music score" }] } },
], { actor: "demo" }).project;
// Duplicate captions: the source clip carries the full transcript as
// clip.caption (that is how the Director read the words) and the plan
// added a caption track. The renderer burns in both, so drop the clip
// caption when a caption track exists.
const hasCaptionTrack = project.timeline.tracks.some(t => t.kind === "caption" && t.clips.length > 0);
const timeline = hasCaptionTrack
  ? { ...project.timeline, tracks: project.timeline.tracks.map(t => t.kind === "video"
      ? { ...t, clips: t.clips.map(({ caption, ...clip }) => clip) }
      : t) }
  : project.timeline;
const main = join(out, "hero.mp4"), vert = join(out, "hero-9x16.mp4");
await renderTimeline({ timeline, assets: project.assets, grades: project.colourGrades, outputPath: main, ducking: { enabled: true } },
  { onProgress: p => process.stdout.write(`\r   ${Math.round(p)}%`) });
console.log("\n  ", main);
await renderTimeline({ timeline, assets: project.assets, grades: project.colourGrades, outputPath: vert, aspect: "9:16", ducking: { enabled: true } });
console.log("  ", vert);

console.log("5/6 export QC…");
const qc = await runQc(main, { timeline });
console.log("   pass:", qc.pass, "issues:", qc.issues.map(i => i.code).join(", ") || "none");

console.log("6/6 outputs: hero.mp4 + hero-9x16.mp4 (score mixed in, ducked) + score.wav");
console.log("\nDone. Outputs in", out);
