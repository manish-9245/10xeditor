import { test } from "node:test";
import assert from "node:assert/strict";
import { runEval, runQc, seededDefectFixtures } from "../src/index.ts";

test("eval scorer: QC catches every seeded defect, clean project stays clean", () => {
  const report = runEval();
  for (const result of report.results) {
    assert.ok(result.pass, `${result.name}: missed=${result.missed} unexpected=${result.unexpectedErrors} found=${result.found}`);
  }
  assert.equal(report.score, 1);
  assert.equal(report.passed, report.total);
  assert.ok(report.total >= 8);
});

test("fixtures cover the required QC areas", () => {
  const expected = new Set(seededDefectFixtures().flatMap((f) => f.expectCodes));
  for (const code of ["caption_safe_area", "loudness_off_target", "black_clip", "black_gap", "clip_overlap", "missing_asset"]) {
    assert.ok(expected.has(code), `missing fixture for ${code}`);
  }
});

test("QC is deterministic", () => {
  const fixture = seededDefectFixtures()[1];
  assert.deepEqual(runQc(fixture.project, fixture.qc), runQc(fixture.project, fixture.qc));
});
