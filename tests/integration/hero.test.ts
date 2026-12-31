/**
 * Hero workflow, end to end through the daemon HTTP API — the exact path a
 * studio user takes, with real ffmpeg media and no API key:
 *
 *   generate clip -> create project -> add asset/clip ops -> Director plan
 *   -> approve -> render MP4 (poll job) -> probe + QC -> 9:16 variant
 *   -> ingest link reference + grade-from-reference-picture
 *
 * Media is tiny (320x180, 3s, lavfi) so the whole file runs in seconds.
 * Error paths assert client mistakes are 400/404 with the error envelope,
 * never 500.
 */
import { test, before, after } from "node:test";
import { join } from "node:path";
import {
  assertFile, expectArray, expectBoolean, expectNonEmptyString, expectNumber,
  expectOneOf, expectRecord, expectString, ffprobe, generateImage, generateVideo,
  guard, makeTempDir, pollJob, recorderFor, removeDir, seededRng, startDaemon,
  streamOf, type TestDaemon,
} from "./helpers.ts";

let daemon: TestDaemon;
let workDir: string;

before(async () => {
  workDir = await makeTempDir("tenx-hero");
  daemon = await startDaemon({ workDir });
});

after(async () => {
  await daemon.close();
  await removeDir(workDir);
});

/** Director-QC shape (project QC, distinct from engine file QC). */
function assertDirectorQc(rec: ReturnType<typeof recorderFor>, qc: unknown, path: string): void {
  const report = expectRecord(rec, qc, path);
  expectBoolean(rec, report.ok, `${path}.ok`);
  const issues = expectArray(rec, report.issues, `${path}.issues`);
  for (const [i, issue] of issues.entries()) {
    const item = expectRecord(rec, issue, `${path}.issues[${i}]`);
    expectOneOf(rec, item.severity, ["error", "warning", "info"], `${path}.issues[${i}].severity`);
    expectNonEmptyString(rec, item.code, `${path}.issues[${i}].code`);
    expectNonEmptyString(rec, item.message, `${path}.issues[${i}].message`);
  }
  const counts = expectRecord(rec, report.counts, `${path}.counts`);
  const total = expectNumber(rec, counts.error, `${path}.counts.error`)
    + expectNumber(rec, counts.warning, `${path}.counts.warning`)
    + expectNumber(rec, counts.info, `${path}.counts.info`);
  rec.assertEqual(total, issues.length, `${path}.counts must add up to issues.length`);
  const loudness = expectRecord(rec, report.loudness, `${path}.loudness`);
  expectNumber(rec, loudness.targetLufs, `${path}.loudness.targetLufs`);
  expectOneOf(rec, loudness.status, ["pass", "fail", "unmeasured", "no-audio"], `${path}.loudness.status`);
  const metrics = expectRecord(rec, report.metrics, `${path}.metrics`);
  for (const key of ["cutDensityPerMinute", "captionMaxCharsPerSec", "captionMaxLines",
    "skinHueDeviationProxy", "maxZoomJump", "maxReframeJump"]) {
    expectNumber(rec, metrics[key], `${path}.metrics.${key}`);
  }
  const stats = expectRecord(rec, report.stats, `${path}.stats`);
  expectNumber(rec, stats.durationMs, `${path}.stats.durationMs`);
  expectNumber(rec, stats.videoClips, `${path}.stats.videoClips`);
}

test("hero: project -> ops -> Director plan/approve -> render -> QC -> 9:16 variant", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  const client = daemon.clientFor(rec);
  const rng = seededRng("hero");
  await guard(rec, async () => {
    // -- 1. Deterministic source media -------------------------------------
    rec.step("generate 320x180 talking-head-like clip with ffmpeg lavfi");
    const source = await generateVideo(workDir, {
      name: "talking-head.mp4", width: 320, height: 180, fps: 30,
      durationSec: 3, toneHz: 180 + rng.int(0, 40),
    });
    rec.setContext("source", source.path);
    await assertFile(rec, source.path, { minBytes: 5_000, what: "generated source clip" });
    const sourceProbe = await ffprobe(source.path);
    rec.record("ffprobe source", sourceProbe);
    rec.assertEqual(streamOf(sourceProbe, "video")?.codec_name, "h264", "source video codec");
    rec.assertEqual(streamOf(sourceProbe, "video")?.width, 320, "source width");
    rec.assertEqual(streamOf(sourceProbe, "video")?.height, 180, "source height");
    rec.assertEqual(streamOf(sourceProbe, "audio")?.codec_name, "aac", "source audio codec");
    rec.assert(Math.abs(sourceProbe.durationMs - 3_000) <= 250,
      `source duration ~3000ms, got ${sourceProbe.durationMs}ms`, { durationMs: sourceProbe.durationMs });

    // -- 2. Create project --------------------------------------------------
    rec.step("create project via POST /projects");
    const created = await client.post("/projects", { name: "Hero cut", width: 320, height: 180, fps: 30 });
    client.expectStatus(created, 201, "create project");
    const project = expectRecord(rec, created.body.project, "project");
    const projectId = expectNonEmptyString(rec, project.id, "project.id");
    rec.setContext("projectId", projectId);
    rec.assertEqual(project.name, "Hero cut", "project name round-trips");
    rec.assertEqual(project.version, 1, "project IR version");
    const timeline0 = expectRecord(rec, project.timeline, "project.timeline");
    rec.assertEqual(timeline0.width, 320, "timeline width");
    rec.assertEqual(timeline0.height, 180, "timeline height");
    rec.assertEqual(timeline0.fps, 30, "timeline fps");
    const trackIds = expectArray(rec, timeline0.tracks, "project.timeline.tracks")
      .map((track) => expectRecord(rec, track, "track").id);
    rec.assertDeepEqual(trackIds, ["track_v1", "track_a1", "track_captions"],
      "new projects start with V1/A1/Captions tracks");
    rec.assertDeepEqual(project.assets, [], "new project has no assets");
    rec.assertDeepEqual(project.opLog, [], "new project has an empty op-log");

    // -- 3. Add asset + captioned clip ops ----------------------------------
    rec.step("apply asset.add + timeline.addClip ops");
    const words = "um so today we make an amazing video uh now".split(" ")
      .map((text, i) => ({ text, startMs: 200 + i * 300, endMs: 200 + i * 300 + 250 }));
    const applied = await client.post(`/projects/${projectId}/ops`, {
      actor: "integration-test",
      ops: [
        {
          type: "asset.add",
          asset: {
            id: "a1", kind: "video", name: "talking-head.mp4", uri: source.path,
            durationMs: 3_000, width: 320, height: 180,
          },
        },
        {
          type: "timeline.addClip", trackId: "track_v1",
          clip: {
            id: "c1", assetId: "a1", startMs: 0, durationMs: 3_000,
            caption: { text: words.map((w) => w.text).join(" "), words },
          },
        },
      ],
    });
    client.expectStatus(applied, 200, "apply ops");
    const diff = expectRecord(rec, applied.body.diff, "diff");
    rec.assertEqual(diff.opsApplied, 2, "both ops applied");
    rec.assertEqual(expectArray(rec, diff.summaries, "diff.summaries").length, 2,
      "one human summary per op");
    const afterOps = expectRecord(rec, applied.body.project, "project");
    rec.assertEqual(expectArray(rec, afterOps.assets, "project.assets").length, 1, "asset stored");
    const opLog = expectArray(rec, afterOps.opLog, "project.opLog");
    rec.assertEqual(opLog.length, 2, "ops are logged");
    rec.assertEqual(expectRecord(rec, opLog[0], "opLog[0]").actor, "integration-test",
      "op actor is recorded");

    // -- 4. Director plan (dry run: project must not change yet) ------------
    rec.step("Director plan via POST /director/plan");
    const planned = await client.post("/director/plan", {
      projectId,
      prompt: "clean up the talking head, remove fillers, add captions, natural grade, add lofi music",
    });
    client.expectStatus(planned, 200, "director plan");
    const plan = expectRecord(rec, planned.body.plan, "plan");
    expectNonEmptyString(rec, plan.id, "plan.id");
    rec.assertEqual(plan.projectId, projectId, "plan targets the project");
    rec.assertEqual(plan.status, "awaiting-approval", "plan awaits approval");
    const brain = expectRecord(rec, plan.brain, "plan.brain");
    expectNonEmptyString(rec, brain.name, "plan.brain.name");
    rec.assertEqual(brain.kind, "builtin", "no API key -> builtin brain");
    const steps = expectArray(rec, plan.steps, "plan.steps");
    rec.assert(steps.length >= 4, `plan has >=4 steps, got ${steps.length}`, { steps });
    let plannedOps = 0;
    for (const [i, step] of steps.entries()) {
      const s = expectRecord(rec, step, `plan.steps[${i}]`);
      expectNonEmptyString(rec, s.id, `plan.steps[${i}].id`);
      expectNonEmptyString(rec, s.title, `plan.steps[${i}].title`);
      plannedOps += expectArray(rec, s.ops, `plan.steps[${i}].ops`).length;
    }
    rec.assert(plannedOps > 0, "plan contains real ops, not just prose", { plannedOps });
    const validation = expectRecord(rec, plan.validation, "plan.validation");
    rec.assertEqual(validation.ok, true, "plan validates against the project");
    expectArray(rec, validation.issues, "plan.validation.issues");
    const planDiff = expectRecord(rec, plan.diff, "plan.diff");
    rec.assert(expectNumber(rec, planDiff.opsApplied, "plan.diff.opsApplied") > 0,
      "plan diff previews applied ops");
    expectArray(rec, planDiff.flaggedSteps, "plan.diff.flaggedSteps");
    expectRecord(rec, planDiff.before, "plan.diff.before");
    expectRecord(rec, planDiff.after, "plan.diff.after");
    expectNumber(rec, planDiff.durationDeltaMs, "plan.diff.durationDeltaMs");

    const untouched = await client.get(`/projects/${projectId}`);
    client.expectStatus(untouched, 200, "fetch project after plan");
    rec.assertEqual(
      expectArray(rec, expectRecord(rec, untouched.body.project, "project").opLog, "project.opLog").length,
      2, "planning is a dry run: op-log unchanged before approval");

    // -- 5. Approve ----------------------------------------------------------
    rec.step("approve plan via POST /director/approve");
    const approved = await client.post("/director/approve", { projectId, acknowledgeFlagged: true });
    client.expectStatus(approved, 200, "director approve");
    const approveDiff = expectRecord(rec, approved.body.diff, "diff");
    rec.assert(expectNumber(rec, approveDiff.opsApplied, "diff.opsApplied") > 0,
      "approval applied ops");
    assertDirectorQc(rec, approved.body.qc, "qc");
    const edited = expectRecord(rec, approved.body.project, "project");
    rec.assert(expectArray(rec, edited.colourGrades, "project.colourGrades").length >= 1,
      "Director added a colour grade");
    const music = expectRecord(rec, edited.music, "project.music");
    rec.assert(expectNumber(rec, music.bpm, "project.music.bpm") > 0, "lofi score has a tempo");
    rec.assert(expectArray(rec, music.tracks, "project.music.tracks").length >= 1,
      "lofi score has tracks");
    const editedTimeline = expectRecord(rec, edited.timeline, "project.timeline");
    const tracks = expectArray(rec, editedTimeline.tracks, "project.timeline.tracks")
      .map((track) => expectRecord(rec, track, "track"));
    const videoTrack = tracks.find((track) => track.kind === "video");
    const captionTrack = tracks.find((track) => track.kind === "caption");
    rec.assert(videoTrack !== undefined && expectArray(rec, videoTrack.clips, "video clips").length >= 1,
      "video track still has clips after cleanup");
    rec.assert(captionTrack !== undefined && expectArray(rec, captionTrack.clips, "caption clips").length >= 1,
      "Director generated caption clips");

    const directorQc = await client.post("/director/qc", { projectId });
    client.expectStatus(directorQc, 200, "director qc");
    assertDirectorQc(rec, directorQc.body.qc, "qc");

    // -- 6. Render a real MP4 and poll the job ------------------------------
    rec.step("render via POST /render and poll GET /jobs/:id");
    const outputPath = join(workDir, "hero.mp4");
    const render = await client.post("/render", {
      projectId, outputPath, preset: "ultrafast", crf: 28,
    });
    client.expectStatus(render, 202, "queue render");
    const queued = expectRecord(rec, render.body.job, "job");
    const renderJobId = expectNonEmptyString(rec, queued.id, "job.id");
    rec.assertEqual(queued.kind, "render", "render job kind");
    expectOneOf(rec, queued.status, ["queued", "running", "done"], "job.status");
    expectNumber(rec, queued.progress, "job.progress");

    const renderJob = await pollJob(client, renderJobId, { recorder: rec, what: "hero render" });
    const renderResult = expectRecord(rec, renderJob.result, "job.result");
    rec.assertEqual(renderResult.path, outputPath, "render result path");
    rec.assertEqual(renderResult.width, 320, "render width");
    rec.assertEqual(renderResult.height, 180, "render height");
    const renderDurationMs = expectNumber(rec, renderResult.durationMs, "job.result.durationMs");
    rec.assert(renderDurationMs >= 1_500 && renderDurationMs <= 3_250,
      `render duration reflects the cleaned timeline, got ${renderDurationMs}ms`,
      { renderDurationMs });
    rec.assert(expectNumber(rec, renderResult.videoClips, "job.result.videoClips") >= 1,
      "render used >=1 video clip");
    rec.assert(expectNumber(rec, renderResult.captions, "job.result.captions") >= 1,
      "render burned in >=1 caption cue");
    await assertFile(rec, outputPath, { minBytes: 10_000, what: "rendered MP4" });

    rec.step("verify rendered MP4 with ffprobe + POST /probe");
    const probe = await ffprobe(outputPath);
    rec.record("ffprobe hero.mp4", probe);
    rec.assertIncludes(probe.format.format_name ?? "", "mp4", "output container is MP4");
    rec.assertEqual(streamOf(probe, "video")?.codec_name, "h264", "output video codec");
    rec.assertEqual(streamOf(probe, "video")?.width, 320, "output width");
    rec.assertEqual(streamOf(probe, "video")?.height, 180, "output height");
    rec.assertEqual(streamOf(probe, "audio")?.codec_name, "aac", "output audio codec");
    rec.assert(Math.abs(probe.durationMs - renderDurationMs) <= 400,
      `ffprobe duration ${probe.durationMs}ms agrees with job result ${renderDurationMs}ms`,
      { probeDurationMs: probe.durationMs, renderDurationMs });

    const probed = await client.post("/probe", { path: outputPath });
    client.expectStatus(probed, 200, "probe endpoint");
    const probeBody = expectRecord(rec, probed.body.probe, "probe");
    rec.assertEqual(probeBody.width, 320, "probe endpoint width");
    rec.assertEqual(probeBody.height, 180, "probe endpoint height");
    rec.assertEqual(probeBody.hasVideo, true, "probe endpoint hasVideo");
    rec.assertEqual(probeBody.hasAudio, true, "probe endpoint hasAudio");
    rec.assert(Math.abs(expectNumber(rec, probeBody.durationMs, "probe.durationMs") - probe.durationMs) <= 100,
      "probe endpoint duration agrees with ffprobe");

    // -- 7. Export QC ---------------------------------------------------------
    rec.step("export QC via POST /qc");
    const qcRes = await client.post("/qc", { path: outputPath, projectId });
    client.expectStatus(qcRes, 200, "qc endpoint");
    const qc = expectRecord(rec, qcRes.body.qc, "qc");
    rec.assertEqual(qc.path, outputPath, "qc path");
    rec.assertEqual(qc.width, 320, "qc width");
    rec.assertEqual(qc.height, 180, "qc height");
    rec.assertEqual(qc.hasVideo, true, "qc hasVideo");
    rec.assertEqual(qc.hasAudio, true, "qc hasAudio");
    expectBoolean(rec, qc.pass, "qc.pass");
    rec.assertEqual(qc.pass, true, "hero export passes QC (warnings allowed, no errors)");
    const loudness = expectRecord(rec, qc.loudness, "qc.loudness");
    expectNumber(rec, loudness.integratedLufs, "qc.loudness.integratedLufs");
    expectNumber(rec, loudness.truePeakDbtp, "qc.loudness.truePeakDbtp");
    for (const key of ["blackSegments", "silenceSegments", "captionIssues", "issues"]) {
      for (const [i, item] of expectArray(rec, qc[key], `qc.${key}`).entries()) {
        expectRecord(rec, item, `qc.${key}[${i}]`);
      }
    }
    for (const [i, issue] of expectArray(rec, qc.issues, "qc.issues").entries()) {
      const item = expectRecord(rec, issue, `qc.issues[${i}]`);
      expectOneOf(rec, item.severity, ["error", "warning"], `qc.issues[${i}].severity`);
      expectNonEmptyString(rec, item.code, `qc.issues[${i}].code`);
      expectNonEmptyString(rec, item.message, `qc.issues[${i}].message`);
      rec.assert(item.severity !== "error", "passing QC has no error-severity issues", { issue: item });
    }

    // -- 8. 9:16 variant -------------------------------------------------------
    rec.step("9:16 variant via POST /variants {render:true}");
    const variantDir = join(workDir, "variants");
    const variantsRes = await client.post("/variants", {
      projectId, aspects: ["9:16"], render: true, outputDir: variantDir,
      preset: "ultrafast", crf: 28,
    });
    client.expectStatus(variantsRes, 200, "variants endpoint");
    const variants = expectArray(rec, variantsRes.body.variants, "variants");
    rec.assertEqual(variants.length, 1, "one variant planned");
    const variant = expectRecord(rec, variants[0], "variants[0]");
    rec.assertEqual(variant.aspect, "9:16", "variant aspect");
    // Long edge is preserved: a 320x180 timeline yields 180x320 vertical.
    rec.assertEqual(variant.width, 180, "variant width");
    rec.assertEqual(variant.height, 320, "variant height");
    const crop = expectRecord(rec, variant.crop, "variants[0].crop");
    for (const key of ["x", "y", "width", "height"]) expectNumber(rec, crop[key], `variants[0].crop.${key}`);
    rec.assert((crop.x as number) >= 0 && (crop.x as number) + (crop.width as number) <= 320,
      "crop rect stays inside the source frame", { crop });
    const focal = expectRecord(rec, variant.focal, "variants[0].focal");
    for (const key of ["x", "y"]) {
      const value = expectNumber(rec, focal[key], `variants[0].focal.${key}`);
      rec.assert(value >= 0 && value <= 1, `focal.${key} is normalised`, { focal });
    }
    rec.assert(expectArray(rec, variant.ops, "variants[0].ops").length >= 4,
      "variant plan carries reframe keyframe ops");

    const variantJobs = expectArray(rec, variantsRes.body.jobs, "jobs");
    rec.assertEqual(variantJobs.length, 1, "one variant render job queued");
    const variantJobId = expectNonEmptyString(
      rec, expectRecord(rec, variantJobs[0], "jobs[0]").id, "jobs[0].id");
    const variantJob = await pollJob(client, variantJobId, { recorder: rec, what: "9:16 variant render" });
    const variantResult = expectRecord(rec, variantJob.result, "job.result");
    rec.assertEqual(variantResult.aspect, "9:16", "variant job aspect");
    rec.assertEqual(variantResult.width, 180, "variant job width");
    rec.assertEqual(variantResult.height, 320, "variant job height");

    const variantPath = join(variantDir, "variant-9x16.mp4");
    rec.assertEqual(variantResult.path, variantPath, "variant output path");
    await assertFile(rec, variantPath, { minBytes: 10_000, what: "9:16 variant MP4" });
    const variantProbe = await ffprobe(variantPath);
    rec.record("ffprobe variant-9x16.mp4", variantProbe);
    rec.assertEqual(streamOf(variantProbe, "video")?.codec_name, "h264", "variant video codec");
    rec.assertEqual(streamOf(variantProbe, "video")?.width, 180, "variant ffprobe width");
    rec.assertEqual(streamOf(variantProbe, "video")?.height, 320, "variant ffprobe height");
    rec.assertEqual(streamOf(variantProbe, "audio")?.codec_name, "aac", "variant audio codec");
    const ratio = 180 / 320;
    rec.assert(Math.abs(ratio - 9 / 16) < 0.01, "variant is really 9:16", { ratio });
    rec.assert(Math.abs(variantProbe.durationMs - probe.durationMs) <= 400,
      "variant duration matches the hero render",
      { variantDurationMs: variantProbe.durationMs, heroDurationMs: probe.durationMs });

    // -- 9. Both jobs are listed by the one job manager -----------------------
    rec.step("GET /jobs lists render + variant jobs");
    const jobsRes = await client.get("/jobs");
    client.expectStatus(jobsRes, 200, "list jobs");
    const jobIds = expectArray(rec, jobsRes.body.jobs, "jobs")
      .map((job) => expectRecord(rec, job, "job").id);
    rec.assert(jobIds.includes(renderJobId), "render job is listed", { jobIds });
    rec.assert(jobIds.includes(variantJobId), "variant job is listed", { jobIds });
  });
});

test("hero ingest: link reference + grade-from-reference-picture (rights-gated)", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  const client = daemon.clientFor(rec);
  await guard(rec, async () => {
    rec.step("link reference records kind/studio/provenance without downloading");
    const link = await client.post("/ingest/link", {
      url: "https://example.com/looks/teal-orange.jpg",
      rights: { rightsBasis: "own-content", rightsConfirmed: true },
    });
    client.expectStatus(link, 200, "ingest link (image)");
    const reference = expectRecord(rec, link.body.reference, "reference");
    rec.assertEqual(reference.url, "https://example.com/looks/teal-orange.jpg", "reference url");
    rec.assertEqual(reference.kind, "image", "image link classified");
    rec.assertEqual(reference.studio, "colour", "image reference routes to colour studio");
    const provenance = expectRecord(rec, reference.provenance, "reference.provenance");
    rec.assertEqual(provenance.sourceUrl, reference.url, "provenance sourceUrl");
    rec.assertEqual(provenance.rightsBasis, "own-content", "provenance rightsBasis");
    rec.assertEqual(provenance.rightsConfirmed, true, "provenance rightsConfirmed");
    expectNonEmptyString(rec, provenance.fetchedAt, "reference.provenance.fetchedAt");
    rec.assert(!Number.isNaN(Date.parse(provenance.fetchedAt as string)),
      "provenance.fetchedAt is an ISO timestamp", { fetchedAt: provenance.fetchedAt });

    const lut = await client.post("/ingest/link", {
      url: "https://example.com/luts/film.cube",
      rights: { rightsBasis: "creative-commons", licenceNote: "CC0", rightsConfirmed: true },
    });
    client.expectStatus(lut, 200, "ingest link (lut)");
    const lutReference = expectRecord(rec, lut.body.reference, "reference");
    rec.assertEqual(lutReference.kind, "lut", "LUT link classified");
    rec.assertEqual(lutReference.studio, "colour", "LUT reference routes to colour studio");
    rec.assertEqual(
      expectRecord(rec, lutReference.provenance, "reference.provenance").licenceNote, "CC0",
      "licence note is kept in provenance");

    rec.step("rights gate: no confirmation / licensed-without-note are 400");
    const noRights = await client.post("/ingest/link", { url: "https://example.com/look.jpg" });
    client.expectError(noRights, 400, "link without rights", "rights_not_confirmed");
    const unconfirmed = await client.post("/ingest/link", {
      url: "https://example.com/look.jpg",
      rights: { rightsBasis: "own-content", rightsConfirmed: false },
    });
    client.expectError(unconfirmed, 400, "link with rightsConfirmed:false", "rights_not_confirmed");
    const noNote = await client.post("/ingest/link", {
      url: "https://example.com/look.jpg",
      rights: { rightsBasis: "licensed", rightsConfirmed: true },
    });
    client.expectError(noNote, 400, "licensed link without a licence note", "licence_note_required");

    rec.step("grade from a locally generated reference picture");
    const referenceImage = await generateImage(workDir, { name: "grade-reference.png" });
    await assertFile(rec, referenceImage, { minBytes: 500, what: "reference image" });
    const graded = await client.post("/ingest/grade-reference", {
      path: referenceImage, intensity: 0.6,
    });
    client.expectStatus(graded, 200, "grade-reference");
    const grade = expectRecord(rec, graded.body.grade, "grade");
    expectNonEmptyString(rec, grade.id, "grade.id");
    expectNonEmptyString(rec, grade.name, "grade.name");
    const cdl = expectRecord(rec, grade.cdl, "grade.cdl");
    for (const key of ["slope", "offset", "power"]) {
      const triple = expectArray(rec, cdl[key], `grade.cdl.${key}`);
      rec.assertEqual(triple.length, 3, `grade.cdl.${key} is an RGB triple`);
      triple.forEach((v, i) => expectNumber(rec, v, `grade.cdl.${key}[${i}]`));
    }
    expectNumber(rec, cdl.saturation, "grade.cdl.saturation");
    rec.assertEqual(graded.body.intensity, 0.6, "intensity echoes the request");
    const confidence = expectNumber(rec, graded.body.confidence, "confidence");
    rec.assert(confidence >= 0 && confidence <= 1, "confidence is normalised", { confidence });
    expectArray(rec, graded.body.warnings, "warnings");
    const palette = expectArray(rec, graded.body.palette, "palette");
    rec.assert(palette.length >= 1, "palette has at least one colour");
    let shareTotal = 0;
    for (const [i, entry] of palette.entries()) {
      const swatch = expectRecord(rec, entry, `palette[${i}]`);
      const rgb = expectArray(rec, swatch.rgb, `palette[${i}].rgb`);
      rec.assertEqual(rgb.length, 3, `palette[${i}].rgb is a triple`);
      rgb.forEach((v, j) => {
        const channel = expectNumber(rec, v, `palette[${i}].rgb[${j}]`);
        rec.assert(channel >= 0 && channel <= 1, "palette channels are normalised", { channel });
      });
      shareTotal += expectNumber(rec, swatch.share, `palette[${i}].share`);
    }
    rec.assert(shareTotal <= 1.001, "palette shares sum to <= 1", { shareTotal });
    const cubeText = expectString(rec, graded.body.cubeText, "cubeText");
    rec.assertIncludes(cubeText, "LUT_3D_SIZE", "grade bakes a .cube LUT");
    const ops = expectArray(rec, graded.body.ops, "ops");
    rec.assertEqual(ops.length, 1, "grade-reference returns one op");
    rec.assertEqual(expectRecord(rec, ops[0], "ops[0]").type, "colour.upsertGrade",
      "returned op upserts the grade");

    rec.step("returned grade op applies cleanly to a fresh project");
    const created = await client.post("/projects", { name: "Grade target", width: 320, height: 180, fps: 30 });
    client.expectStatus(created, 201, "create grade target project");
    const targetId = expectNonEmptyString(
      rec, expectRecord(rec, created.body.project, "project").id, "project.id");
    const applied = await client.post(`/projects/${targetId}/ops`, { actor: "ingest", ops });
    client.expectStatus(applied, 200, "apply grade op");
    const grades = expectArray(
      rec, expectRecord(rec, applied.body.project, "project").colourGrades, "project.colourGrades");
    rec.assertEqual(grades.length, 1, "grade stored on the project");
    rec.assertEqual(expectRecord(rec, grades[0], "colourGrades[0]").id, grade.id,
      "stored grade is the reference grade");
  });
});

test("hero error paths: bad JSON / bad ops / missing things are 4xx, never 500", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  const client = daemon.clientFor(rec);
  await guard(rec, async () => {
    const created = await client.post("/projects", { name: "Error paths", width: 320, height: 180, fps: 30 });
    client.expectStatus(created, 201, "create project");
    const projectId = expectNonEmptyString(
      rec, expectRecord(rec, created.body.project, "project").id, "project.id");

    const cases: { what: string; run: () => Promise<{ status: number }>; status: number; code?: string }[] = [
      {
        what: "malformed JSON body",
        run: () => client.post("/projects", "{not json"),
        status: 400, code: "invalid_json",
      },
      {
        what: "null JSON body",
        run: () => client.post("/projects", "null"),
        status: 400, code: "invalid_json",
      },
      {
        what: "array JSON body",
        run: () => client.post("/director/plan", "[1,2]"),
        status: 400, code: "invalid_json",
      },
      {
        what: "unknown op type",
        run: () => client.post(`/projects/${projectId}/ops`, { ops: [{ type: "nope.nope" }] }),
        status: 400, code: "invalid_op",
      },
      {
        what: "op referencing a missing clip",
        run: () => client.post(`/projects/${projectId}/ops`, {
          ops: [{ type: "timeline.removeClip", trackId: "track_v1", clipId: "missing" }],
        }),
        status: 400, code: "clip_not_found",
      },
      {
        what: "empty ops array",
        run: () => client.post(`/projects/${projectId}/ops`, { ops: [] }),
        status: 400, code: "invalid_ops",
      },
      {
        what: "ops on a missing project",
        run: () => client.post("/projects/nope/ops", { ops: [{ type: "project.rename", name: "x" }] }),
        status: 404, code: "project_not_found",
      },
      {
        what: "director plan for a missing project",
        run: () => client.post("/director/plan", { projectId: "nope", prompt: "hi" }),
        status: 404, code: "project_not_found",
      },
      {
        what: "director approve with no stored plan",
        run: () => client.post("/director/approve", { projectId }),
        status: 404, code: "plan_not_found",
      },
      {
        what: "render for a missing project",
        run: () => client.post("/render", { projectId: "nope", outputPath: join(workDir, "x.mp4") }),
        status: 404, code: "project_not_found",
      },
      {
        what: "probe a missing file",
        run: () => client.post("/probe", { path: join(workDir, "missing.mp4") }),
        status: 404, code: "file_not_found",
      },
      {
        what: "qc a missing file",
        run: () => client.post("/qc", { path: join(workDir, "missing.mp4") }),
        status: 404, code: "file_not_found",
      },
      {
        what: "grade-reference a missing file",
        run: () => client.post("/ingest/grade-reference", { path: join(workDir, "missing.png") }),
        status: 404, code: "file_not_found",
      },
      {
        what: "grade-reference with neither path nor url",
        run: () => client.post("/ingest/grade-reference", {}),
        status: 400,
      },
      {
        what: "ingest/url with a malformed URL",
        run: () => client.post("/ingest/url", {
          url: ":::",
          rights: { rightsBasis: "own-content", rightsConfirmed: true },
        }),
        status: 400, code: "invalid_url",
      },
      {
        what: "ingest/url over plain http",
        run: () => client.post("/ingest/url", {
          url: "http://example.com/clip.mp4",
          rights: { rightsBasis: "own-content", rightsConfirmed: true },
        }),
        status: 400, code: "insecure_url",
      },
      {
        what: "ingest/url to the cloud metadata IP",
        run: () => client.post("/ingest/url", {
          url: "https://169.254.169.254/latest/meta-data",
          rights: { rightsBasis: "own-content", rightsConfirmed: true },
        }),
        status: 400, code: "private_host",
      },
    ];

    for (const { what, run, status, code } of cases) {
      rec.step(`error path: ${what}`);
      const res = await run() as Awaited<ReturnType<typeof client.post>>;
      rec.assert(res.status < 500, `${what} must not be a 500`, { status: res.status, body: res.body });
      client.expectError(res, status, what, code);
    }

    rec.step("failed ops are atomic: project is unchanged");
    const fetched = await client.get(`/projects/${projectId}`);
    client.expectStatus(fetched, 200, "fetch project after failed ops");
    rec.assertDeepEqual(
      expectRecord(rec, fetched.body.project, "project").opLog, [],
      "no failed op was logged");
  });
});
